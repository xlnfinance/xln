import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { redactTelemetryValue } from '../../../support/telemetry-redaction';

export const CLIENT_PERF_KINDS = new Set([
  'perf_investigate',
  'perf_hard_debug',
  'action_stalled',
]);

export type ClientReportKind =
  | 'console_error'
  | 'window_error'
  | 'unhandled_rejection'
  | 'svelte_error'
  | 'perf_investigate'
  | 'perf_hard_debug'
  | 'action_stalled';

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

export const MAX_CLIENT_REPORTS = 2_000;
const MAX_CLIENT_REPORT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SERIALIZED_FIELD_BYTES = 16 * 1024;
const MAX_DISK_REPORTS_PER_MINUTE = 120;

export const sanitizeClientReportPayload = (value: unknown): unknown => {
  if (value === undefined || value === null) return undefined;
  const redacted = redactTelemetryValue(value);
  const encoded = safeStringify(redacted);
  if (encoded.length <= MAX_SERIALIZED_FIELD_BYTES) return redacted;
  return { truncated: true, originalBytes: encoded.length, preview: encoded.slice(0, 2_000) };
};

export const isClientPerfKind = (kind: string): boolean => CLIENT_PERF_KINDS.has(kind);

export const openClientReportJournal = (path: string): ClientReportJournal => {
  const initialReports: ClientReportRecord[] = [];
  let lastId = 0;
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const lines = readFileSync(path, 'utf8').split('\n').filter(line => line.trim().length > 0);
    for (const line of lines.slice(-MAX_CLIENT_REPORTS)) {
      try {
        const parsed = JSON.parse(line) as ClientReportRecord;
        if (parsed && typeof parsed.id === 'number' && typeof parsed.kind === 'string' && typeof parsed.message === 'string') {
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
