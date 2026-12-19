import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { redactTelemetryValue } from '../../../support/telemetry-redaction';

export const CLIENT_PERF_KINDS = new Set([
  'perf_investigate',
  'perf_hard_debug',
  'action_stalled',
]);

export const CLIENT_REPORT_KINDS = [
  'console_error',
  'window_error',
  'unhandled_rejection',
  'svelte_error',
  'perf_investigate',
  'perf_hard_debug',
  'action_stalled',
] as const;

export type ClientReportKind = (typeof CLIENT_REPORT_KINDS)[number];

export type ClientReportRecord = {
  id: number;
  ts: number;
  kind: ClientReportKind;
  severity: 'info' | 'warn' | 'error';
  message: string;
  code?: string | undefined;
  action?: string | undefined;
  phase?: string | undefined;
  durationMs?: number | undefined;
  tier?: string | undefined;
  route?: string | undefined;
  sessionId?: string | undefined;
  runtimeId?: string | undefined;
  entityId?: string | undefined;
  build?: string | undefined;
  stack?: string | undefined;
  spans?: unknown;
  env?: unknown;
};

export type ClientReportJournal = {
  readonly path: string;
  readonly initialReports: ClientReportRecord[];
  readonly lastId: number;
  record(report: ClientReportRecord): void;
};

export const MAX_CLIENT_REPORTS = 500;
const MAX_CLIENT_REPORT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SERIALIZED_FIELD_BYTES = 4 * 1024;
const MAX_DISK_REPORTS_PER_MINUTE = 120;
const MAX_UNAUTH_REPORTS_PER_MINUTE = 120;

const VALID_REPORT_KINDS = new Set<string>(CLIENT_REPORT_KINDS);

const optionalStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const optionalNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const parsePersistedClientReport = (raw: unknown): ClientReportRecord | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = obj['id'];
  const ts = obj['ts'];
  const kind = obj['kind'];
  const message = obj['message'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return null;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  if (typeof kind !== 'string' || !VALID_REPORT_KINDS.has(kind)) return null;
  if (typeof message !== 'string') return null;
  const severityRaw = obj['severity'];
  if (severityRaw !== 'info' && severityRaw !== 'warn' && severityRaw !== 'error') return null;
  const severity: 'info' | 'warn' | 'error' = severityRaw;
  return {
    id,
    ts,
    kind: kind as ClientReportKind,
    severity,
    message,
    code: optionalStr(obj['code']),
    action: optionalStr(obj['action']),
    phase: optionalStr(obj['phase']),
    durationMs: optionalNum(obj['durationMs']),
    tier: optionalStr(obj['tier']),
    route: optionalStr(obj['route']),
    sessionId: optionalStr(obj['sessionId']),
    runtimeId: optionalStr(obj['runtimeId']),
    entityId: optionalStr(obj['entityId']),
    build: optionalStr(obj['build']),
    stack: optionalStr(obj['stack']),
    spans: obj['spans'],
    env: obj['env'],
  };
};

let unauthWindowStartMs = 0;
let unauthWindowCount = 0;

export const allowUnauthenticatedClientReport = (nowMs = Date.now()): boolean => {
  if (nowMs - unauthWindowStartMs >= 60_000) {
    unauthWindowStartMs = nowMs;
    unauthWindowCount = 0;
  }
  if (unauthWindowCount >= MAX_UNAUTH_REPORTS_PER_MINUTE) return false;
  unauthWindowCount += 1;
  return true;
};

export const sanitizeClientReportPayload = (value: unknown): unknown => {
  if (value === undefined || value === null) return undefined;
  const redacted = redactTelemetryValue(value);
  const encoded = safeStringify(redacted);
  if (encoded.length <= MAX_SERIALIZED_FIELD_BYTES) return redacted;
  return { truncated: true, originalBytes: encoded.length, preview: encoded.slice(0, 2_000) };
};

export const isClientPerfKind = (kind: string): boolean => CLIENT_PERF_KINDS.has(kind);

export const isValidClientReportKind = (kind: string): kind is ClientReportKind =>
  VALID_REPORT_KINDS.has(kind);

export const openClientReportJournal = (path: string): ClientReportJournal => {
  const initialReports: ClientReportRecord[] = [];
  let lastId = 0;
  if (existsSync(path)) {
    const lines = readFileSync(path, 'utf8').split('\n').filter(line => line.trim().length > 0);
    for (const line of lines.slice(-MAX_CLIENT_REPORTS)) {
      try {
        const parsedRaw: unknown = JSON.parse(line);
        const parsed = parsePersistedClientReport(parsedRaw);
        if (parsed) {
          initialReports.push(parsed);
          if (parsed.id > lastId) lastId = parsed.id;
        }
      } catch {
        // Ignore a single truncated tail line after hard process termination; keep all valid prior reports.
      }
    }
  }
  let windowStartMs = 0;
  let windowWrites = 0;
  return {
    path,
    initialReports,
    lastId,
    record(report: ClientReportRecord): void {
      try {
        const now = Date.now();
        if (now - windowStartMs >= 60_000) {
          windowStartMs = now;
          windowWrites = 0;
        }
        if (windowWrites >= MAX_DISK_REPORTS_PER_MINUTE) return;
        windowWrites += 1;
        mkdirSync(dirname(path), { recursive: true });
        if (existsSync(path) && statSync(path).size >= MAX_CLIENT_REPORT_FILE_BYTES) {
          renameSync(path, `${path}.prev`);
        }
        appendFileSync(path, `${safeStringify(report)}\n`, 'utf8');
      } catch {
        // Never allow telemetry persistence I/O to take down the Runtime or relay.
      }
    },
  };
};

export const queryClientReports = (
  reports: readonly ClientReportRecord[],
  filters: {
    kind?: string | undefined;
    action?: string | undefined;
    minDurationMs?: number | undefined;
    since?: number | undefined;
    limit?: number | undefined;
  },
): ClientReportRecord[] => {
  const limit = Math.max(1, Math.min(500, Math.floor(filters.limit ?? 100)));
  const minDurationMs = Number.isFinite(filters.minDurationMs) ? Number(filters.minDurationMs) : 0;
  const since = Number.isFinite(filters.since) ? Number(filters.since) : 0;
  const filtered: ClientReportRecord[] = [];
  for (let i = reports.length - 1; i >= 0 && filtered.length < limit; i -= 1) {
    const entry = reports[i];
    if (!entry) continue;
    if (filters.kind && entry.kind !== filters.kind) continue;
    if (filters.action && entry.action !== filters.action) continue;
    if (minDurationMs > 0 && (entry.durationMs ?? -1) < minDurationMs) continue;
    if (since > 0 && entry.ts < since) continue;
    filtered.push(entry);
  }
  return filtered;
};
