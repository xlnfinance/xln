import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { redactTelemetryValue } from '../../../support/telemetry-redaction';

const CLIENT_PERF_KINDS = ['perf_investigate', 'perf_hard_debug', 'action_stalled'] as const;

const CLIENT_REPORT_KINDS = [
  'console_error',
  'window_error',
  'unhandled_rejection',
  'svelte_error',
  ...CLIENT_PERF_KINDS,
] as const;

export type ClientReportKind = (typeof CLIENT_REPORT_KINDS)[number];

/** Optional text fields of a report and the longest value ingest keeps. */
const CLIENT_REPORT_TEXT_LIMITS = {
  code: 200,
  action: 120,
  phase: 160,
  tier: 80,
  route: 500,
  sessionId: 100,
  runtimeId: 200,
  entityId: 200,
  build: 200,
  stack: 8000,
} as const;

type ClientReportText = { [Field in keyof typeof CLIENT_REPORT_TEXT_LIMITS]?: string | undefined };

export const readClientReportText = (
  source: Record<string, unknown>,
  read: (value: unknown, maxLength: number) => string | undefined,
): ClientReportText => Object.fromEntries(
  Object.entries(CLIENT_REPORT_TEXT_LIMITS).map(([field, maxLength]) => [field, read(source[field], maxLength)]),
);

export type ClientReportRecord = ClientReportText & {
  id: number;
  ts: number;
  kind: ClientReportKind;
  severity: 'info' | 'warn' | 'error';
  message: string;
  durationMs?: number | undefined;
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
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return null;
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
    ...readClientReportText(obj, optionalStr),
    durationMs: optionalNum(obj['durationMs']),
    spans: obj['spans'],
    env: obj['env'],
  };
};

/** Admits at most `limit` calls per fixed 60-second window. */
const createMinuteWindow = (limit: number): ((nowMs: number) => boolean) => {
  let startMs = 0;
  let count = 0;
  return nowMs => {
    if (nowMs - startMs >= 60_000) {
      startMs = nowMs;
      count = 0;
    }
    if (count >= limit) return false;
    count += 1;
    return true;
  };
};

const unauthenticatedWindow = createMinuteWindow(MAX_UNAUTH_REPORTS_PER_MINUTE);

export const allowUnauthenticatedClientReport = (nowMs = Date.now()): boolean => unauthenticatedWindow(nowMs);

export const sanitizeClientReportPayload = (value: unknown): unknown => {
  if (value === undefined || value === null) return undefined;
  const redacted = redactTelemetryValue(value);
  const encoded = safeStringify(redacted);
  if (encoded.length <= MAX_SERIALIZED_FIELD_BYTES) return redacted;
  return { truncated: true, originalBytes: encoded.length, preview: encoded.slice(0, 2_000) };
};

export const isClientPerfKind = (kind: string): boolean => CLIENT_PERF_KINDS.some(perfKind => perfKind === kind);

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
  const diskWindow = createMinuteWindow(MAX_DISK_REPORTS_PER_MINUTE);
  return {
    path,
    initialReports,
    lastId,
    record(report: ClientReportRecord): void {
      try {
        if (!diskWindow(Date.now())) return;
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
