import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { safeStringify } from '../../protocol/serialization';
import { appendDurableFileSync } from '../../support/durable-file-sync';
import { hydrateErrorFeedBundle, readErrorFeedSnapshot, setErrorFeedPersistHook } from '../../support/diagnostics/error-feed';
import { readPerfReport, resetPerfRing } from '../../support/diagnostics/perf-ring';
import type { BootRecord, ErrorBundle, SeenLine } from '../../support/diagnostics/types';
import { isRecord } from '../../support/boundary-guards';
import { hasStrictLoopbackDiagnosticsHost } from '../api/server/health/redaction';

const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 250;

type DiagnosticsJournalStatus = 'active' | 'disabled';

let journalDir: string | null = null;
let journalStatus: DiagnosticsJournalStatus = 'disabled';
let appendFd: number | null = null;
let appendSize = 0;
let pendingLines: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let cleanShutdownRecorded = false;
let currentBoot: BootRecord | null = null;

const requireJournalDir = (): string => {
  if (!journalDir) throw new Error('DIAGNOSTICS_JOURNAL_DIR_NOT_SET');
  return journalDir;
};

const errorsPath = (): string => join(requireJournalDir(), 'errors.jsonl');
const errorsRotatedPath = (): string => join(requireJournalDir(), 'errors.jsonl.1');
const fatalPath = (): string => join(requireJournalDir(), 'fatal-errors.jsonl');

const openNonFsyncFd = (): void => {
  if (appendFd !== null || !journalDir) return;
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const path = errorsPath();
  const fd = openSync(path, 'a', 0o600);
  fchmodSync(fd, 0o600);
  appendFd = fd;
  appendSize = statSync(path).size;
};

const flushNonFatal = (): void => {
  if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
  if (journalStatus !== 'active' || pendingLines.length === 0 || !journalDir) return;
  const payload = pendingLines.join('');
  pendingLines = [];
  try {
    openNonFsyncFd();
    if (appendSize + Buffer.byteLength(payload) > MAX_JOURNAL_BYTES) {
      if (appendFd !== null) { closeSync(appendFd); appendFd = null; }
      try { renameSync(errorsPath(), errorsRotatedPath()); } catch { /* rotate race */ }
      openNonFsyncFd();
    }
    if (appendFd !== null) {
      writeSync(appendFd, payload);
      appendSize += Buffer.byteLength(payload);
    }
  } catch {
    journalStatus = 'disabled';
    if (appendFd !== null) { try { closeSync(appendFd); } catch { /* ignore */ } appendFd = null; }
  }
};

const scheduleFlush = (): void => {
  if (flushTimer !== null || journalStatus !== 'active') return;
  flushTimer = setTimeout(flushNonFatal, FLUSH_INTERVAL_MS);
  if (typeof flushTimer === 'object' && 'unref' in flushTimer) flushTimer.unref();
};

const isErrorBundle = (value: unknown): value is ErrorBundle =>
  isRecord(value)
  && typeof value['fingerprint'] === 'string'
  && (value['partition'] === 'fatal' || value['partition'] === 'rejected' || value['partition'] === 'fault')
  && (value['severity'] === 'warn' || value['severity'] === 'error' || value['severity'] === 'fatal')
  && typeof value['scope'] === 'string'
  && typeof value['message'] === 'string'
  && typeof value['code'] === 'string'
  && typeof value['firstAt'] === 'string'
  && typeof value['lastAt'] === 'string'
  && typeof value['count'] === 'number'
  && isRecord(value['fields']);

const loadJsonlFile = (path: string): { lastBootClean: boolean } => {
  let lastBootClean = true;
  if (!existsSync(path)) return { lastBootClean };
  const text = readFileSync(path, 'utf8');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      if (parsed['kind'] === 'boot') lastBootClean = parsed['cleanShutdown'] === true;
      else if (parsed['kind'] === 'bundle' && isErrorBundle(parsed['bundle'])) {
        hydrateErrorFeedBundle(parsed['bundle']);
      }
    } catch {
      // Skip corrupt or half-written trailing lines cleanly on startup.
    }
  }
  return { lastBootClean };
};

export const startDiagnosticsJournal = (dir: string, clockStepUs: number): BootRecord => {
  if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
  pendingLines = [];
  if (appendFd !== null) { try { closeSync(appendFd); } catch { /* ignore */ } appendFd = null; }
  journalDir = dir;
  cleanShutdownRecorded = false;
  const bootId = `boot-${Date.now()}-${process.pid}`;
  let previousBootClean = true;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prevRotated = loadJsonlFile(errorsRotatedPath());
    const prevCurrent = loadJsonlFile(errorsPath());
    const prevFatal = loadJsonlFile(fatalPath());
    previousBootClean = prevCurrent.lastBootClean && prevFatal.lastBootClean && prevRotated.lastBootClean;
    journalStatus = 'active';
    const at = new Date().toISOString();
    // Write an in-flight sentinel so an abrupt exit without stopDiagnosticsJournalCleanly
    // is reported as cleanShutdown=false on the next boot.
    const inFlightBoot: BootRecord = { kind: 'boot', bootId, at, cleanShutdown: false, clockStepUs, pid: process.pid };
    appendDurableFileSync(fatalPath(), `${safeStringify(inFlightBoot)}\n`);
    currentBoot = { kind: 'boot', bootId, at, cleanShutdown: previousBootClean, clockStepUs, pid: process.pid };
  } catch {
    journalStatus = 'disabled';
    currentBoot = { kind: 'boot', bootId, at: new Date().toISOString(), cleanShutdown: false, clockStepUs, pid: process.pid };
  }
  setErrorFeedPersistHook({
    onBundle: (bundle, isFirst) => {
      if (journalStatus !== 'active' || !journalDir) return;
      const line = `${safeStringify({ kind: 'bundle', isFirst, bundle })}\n`;
      if (bundle.partition === 'fatal') {
        try { appendDurableFileSync(fatalPath(), line); } catch { journalStatus = 'disabled'; }
        return;
      }
      pendingLines.push(line);
      scheduleFlush();
    },
    onSeen: (seen: SeenLine) => {
      if (journalStatus !== 'active') return;
      pendingLines.push(`${safeStringify(seen)}\n`);
      scheduleFlush();
    },
  }, bootId);
  return currentBoot;
};

export const flushDiagnosticsJournalWithoutCleanMarker = (): void => {
  flushNonFatal();
  if (appendFd !== null) { try { closeSync(appendFd); } catch { /* ignore */ } appendFd = null; }
};

export const stopDiagnosticsJournalCleanly = (): void => {
  if (cleanShutdownRecorded) return;
  cleanShutdownRecorded = true;
  flushNonFatal();
  if (journalStatus === 'active' && journalDir && currentBoot) {
    try {
      const bye: BootRecord = { ...currentBoot, at: new Date().toISOString(), cleanShutdown: true };
      appendDurableFileSync(fatalPath(), `${safeStringify(bye)}\n`);
    } catch { journalStatus = 'disabled'; }
  }
  if (appendFd !== null) { try { closeSync(appendFd); } catch { /* ignore */ } appendFd = null; }
};

const readDiagnosticsJournalStatus = () => ({
  status: journalStatus,
  dir: journalDir,
  cleanShutdownOnLastBoot: currentBoot?.cleanShutdown ?? true,
  snapshot: readErrorFeedSnapshot(),
});

const NO_CORS_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const isCanonicalDiagnosticsPath = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    const rawPath = parsed.pathname;
    if (rawPath.includes('//') || /%2e/i.test(rawPath)) return false;
    return rawPath === '/api/diagnostics/errors'
      || rawPath === '/api/diagnostics/perf'
      || rawPath === '/api/diagnostics/perf/reset';
  } catch {
    return false;
  }
};

const noCorsJson = (body: unknown, status = 200): Response =>
  new Response(safeStringify(body), { status, headers: NO_CORS_HEADERS });

export type DiagnosticsAuthContext = Readonly<{
  authorized: boolean;
  source: 'bearer' | 'loopback' | 'none';
  unavailable?: boolean;
}>;

export const handleLocalDiagnosticsRequest = (
  request: Request,
  pathname: string,
  auth: DiagnosticsAuthContext,
): Response | null => {
  if (!pathname.toLowerCase().startsWith('/api/diagnostics/')) return null;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: NO_CORS_HEADERS });
  if (!isCanonicalDiagnosticsPath(request.url)) return noCorsJson({ error: 'Invalid diagnostics path' }, 404);
  if (auth.unavailable) return noCorsJson({ error: 'Diagnostics unavailable before runtime ready' }, 503);
  if (!auth.authorized) return noCorsJson({ error: 'Operator access required' }, 403);
  if (auth.source === 'loopback' && !hasStrictLoopbackDiagnosticsHost(request)) {
    return noCorsJson({ error: 'Loopback Host required' }, 403);
  }
  if (pathname === '/api/diagnostics/errors') {
    if (request.method !== 'GET') return noCorsJson({ error: 'Method not allowed' }, 405);
    return noCorsJson(readDiagnosticsJournalStatus(), 200);
  }
  if (pathname === '/api/diagnostics/perf') {
    if (request.method !== 'GET') return noCorsJson({ error: 'Method not allowed' }, 405);
    return noCorsJson(readPerfReport(), 200);
  }
  if (pathname === '/api/diagnostics/perf/reset') {
    if (request.method !== 'POST') return noCorsJson({ error: 'Method not allowed' }, 405);
    const origin = request.headers.get('origin');
    const fetchSite = request.headers.get('sec-fetch-site');
    if (origin) {
      let originOk = false;
      try {
        const parsedOrigin = new URL(origin);
        const parsedRequest = new URL(request.url);
        originOk = (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:')
          && hasStrictLoopbackDiagnosticsHost(new Request(parsedOrigin.toString()))
          && parsedOrigin.host.toLowerCase() === parsedRequest.host.toLowerCase();
      } catch {
        originOk = false;
      }
      if (!originOk) return noCorsJson({ error: 'Cross-origin reset denied' }, 403);
    }
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return noCorsJson({ error: 'Cross-site reset denied' }, 403);
    }
    resetPerfRing();
    return noCorsJson({ ok: true }, 200);
  }
  return noCorsJson({ error: 'Not found' }, 404);
};

export const normalizeLoopbackHost = (host: string): string => {
  const trimmed = host.trim();
  if (trimmed === '0.0.0.0' || trimmed === '::' || !trimmed) return '127.0.0.1';
  return trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
};

export type OrchestratorDiagnosticsChild = Readonly<{
  name: string;
  apiPort: number;
  engine?: string;
}>;

export const handleOrchestratorDiagnosticsRequest = async (
  request: Request,
  pathname: string,
  auth: DiagnosticsAuthContext,
  childHost: string,
  children: readonly OrchestratorDiagnosticsChild[],
): Promise<Response | null> => {
  const local = handleLocalDiagnosticsRequest(request, pathname, auth);
  if (!local) return null;
  if (local.status !== 200 || pathname === '/api/diagnostics/perf/reset') return local;
  const host = normalizeLoopbackHost(childHost);
  const childResults = await Promise.all(children.map(async child => {
    if (child.engine === 'rust') {
      return { name: child.name, engine: 'rust', supported: false };
    }
    try {
      const targetUrl = `http://${host}:${child.apiPort}${pathname}`;
      const resp = await fetch(targetUrl, { signal: AbortSignal.timeout(1500) });
      if (!resp.ok) return { name: child.name, engine: 'ts', supported: true, ok: false, status: resp.status };
      return { name: child.name, engine: 'ts', supported: true, ok: true, data: await resp.json() };
    } catch (error) {
      return { name: child.name, engine: 'ts', supported: true, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return noCorsJson({ orchestrator: await local.json(), children: childResults }, 200);
};
