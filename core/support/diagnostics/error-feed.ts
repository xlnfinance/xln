import { registerLogSinkFailureHandler, registerUnfilteredLogSink, type StructuredLogEvent } from '../logger';
import type { ErrorBundle, ErrorPartition, ReproRef, SeenLine } from './types';

const PARTITION_CAPS: Record<ErrorPartition, number> = { fatal: 32, rejected: 128, fault: 96 };
const LRU_CAP = 1024;
const MAX_STRING_SCAN = 4096;
const MAX_STRING_OUT = 1024;
const MAX_NODE_VISITS = 2000;

const REJECTED_MESSAGES = new Set([
  'entity_inputs.enc_seq_order',
  'entity_inputs.receive_failed',
  'entity_inputs.peer_encryption_key_invalid',
  'session.closed_for_peer_misbehaviour',
  'session.duplicate_rejected',
  'peer_error.uncorrelated',
  'wire_message.deserialize_failed',
  'wire_message.preauth_oversize',
  'wire_message.inbound_queue_overflow',
  'entity_input.batch_tx_evicted',
  'entity_input.discarded',
  'entity_input.flush_dropped',
  'transport_peer_failure.dropped',
  'jurisdiction.dropped_invalid',
]);

type PersistHook = {
  onBundle: (bundle: ErrorBundle, isFirstInBoot: boolean) => void;
  onSeen: (line: SeenLine) => void;
};

let persistHook: PersistHook | null = null;
let sinkFailureCount = 0;
let currentBootId = `boot-${Date.now()}`;
const seenInBoot = new Set<string>();
const fatalRing: ErrorBundle[] = [];
const rejectedRing: ErrorBundle[] = [];
const faultRing: ErrorBundle[] = [];
const rejectedCounts = new Map<string, number>();
const faultCounts = new Map<string, number>();
const fatalByKey = new Map<string, ErrorBundle>();

const ringOf = (partition: ErrorPartition): ErrorBundle[] =>
  partition === 'fatal' ? fatalRing : partition === 'rejected' ? rejectedRing : faultRing;

const normalizeCode = (raw: unknown): string => {
  const text = String(raw ?? '').trim().toUpperCase();
  const match = text.match(/^[A-Z0-9_]+/);
  return match ? match[0].slice(0, 64) : '';
};

const classifyEvent = (event: StructuredLogEvent): ErrorPartition => {
  const code = normalizeCode(event['failureCode'] ?? event['code']);
  // First-match-wins: Fatal > Rejected > Fault.
  if (
    event['severity'] === 'fatal'
    || event.message === 'runtime.loop_fatal'
    || event.message === 'runtime.halted'
    || Boolean(event['failureCode'])
    || code.startsWith('RUNTIME_FRAME_STORAGE_NOT_COMMITTED')
    || code.startsWith('RUNTIME_MUTATION_FAILED')
  ) return 'fatal';
  if (event['action'] === 'discarded' || REJECTED_MESSAGES.has(event.message)) return 'rejected';
  return 'fault';
};

const boundDiagnosticValue = (value: unknown, budget: { left: number }): unknown => {
  if (budget.left <= 0) return '[BUDGET_LIMIT]';
  budget.left -= 1;
  if (typeof value === 'string') {
    const scanned = value.length > MAX_STRING_SCAN ? value.slice(0, MAX_STRING_SCAN) : value;
    return scanned.length > MAX_STRING_OUT ? `${scanned.slice(0, MAX_STRING_OUT)}…` : scanned;
  }
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 32).map(item => boundDiagnosticValue(item, budget));
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= 32 || budget.left <= 0) break;
    out[k] = boundDiagnosticValue(v, budget);
    count += 1;
  }
  return out;
};

const touchLru = (map: Map<string, number>, key: string): number => {
  const next = (map.get(key) ?? 0) + 1;
  map.delete(key);
  map.set(key, next);
  if (map.size > LRU_CAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return next;
};

const extractRepro = (event: StructuredLogEvent, code: string): ReproRef | undefined => {
  const runtimeId = typeof event['runtimeId'] === 'string' ? event['runtimeId'] : undefined;
  const entityId = typeof event['entityId'] === 'string' ? event['entityId'] : undefined;
  const height = typeof event['height'] === 'number' && Number.isFinite(event['height']) ? event['height'] : undefined;
  if (!runtimeId && !entityId && height === undefined && !code) return undefined;
  return { ...(runtimeId ? { runtimeId } : {}), ...(entityId ? { entityId } : {}), ...(height !== undefined ? { height } : {}), ...(code ? { code } : {}) };
};

/** Capture an already-redacted structured log event into the bounded 3-partition error feed. */
export const recordErrorFeedEvent = (event: StructuredLogEvent): void => {
  if (event.level !== 'warn' && event.level !== 'error') return;
  const partition = classifyEvent(event);
  const code = normalizeCode(event['failureCode'] ?? event['code']);
  const fingerprint = `${event.scope}|${event.message}|${code}`;
  const isFirstInBoot = !seenInBoot.has(fingerprint);
  if (isFirstInBoot) {
    if (seenInBoot.size >= 4096) seenInBoot.clear();
    seenInBoot.add(fingerprint);
  }

  if (partition === 'fatal') {
    const dedupeKey = `${String(event['runtimeId'] ?? '')}|${code || event.message}`;
    const existing = fatalByKey.get(dedupeKey);
    const incomingStack = typeof event['stack'] === 'string' ? event['stack'] : undefined;
    if (existing) {
      const merged: ErrorBundle = {
        ...existing,
        lastAt: event.ts,
        count: existing.count + 1,
        ...(existing.stack || !incomingStack ? {} : { stack: incomingStack.slice(0, MAX_STRING_OUT) }),
      };
      fatalByKey.set(dedupeKey, merged);
      const pos = fatalRing.findIndex(item => item.fingerprint === existing.fingerprint && item.repro?.runtimeId === existing.repro?.runtimeId);
      if (pos >= 0) fatalRing[pos] = merged;
      if (persistHook) persistHook.onBundle(merged, false);
      return;
    }
  }

  const ring = ringOf(partition);
  const count = partition === 'rejected'
    ? touchLru(rejectedCounts, fingerprint)
    : partition === 'fault'
      ? touchLru(faultCounts, fingerprint)
      : 1;

  const existingIdx = ring.findIndex(item => item.fingerprint === fingerprint);
  if (existingIdx >= 0 && partition !== 'fatal') {
    const prev = ring[existingIdx];
    if (prev) ring[existingIdx] = { ...prev, lastAt: event.ts, count };
    if (isFirstInBoot && persistHook) {
      persistHook.onSeen({ kind: 'seen', fingerprint, partition, scope: event.scope, message: event.message, code, at: event.ts, bootId: currentBootId });
    }
    return;
  }

  const budget = { left: MAX_NODE_VISITS };
  const rawFields = boundDiagnosticValue(event, budget) as Record<string, unknown>;
  const detail = typeof event['detail'] === 'string' ? event['detail'].slice(0, MAX_STRING_OUT) : undefined;
  const stack = typeof event['stack'] === 'string' ? event['stack'].slice(0, MAX_STRING_OUT) : undefined;
  const repro = extractRepro(event, code);
  const bundle: ErrorBundle = {
    fingerprint,
    partition,
    severity: partition === 'fatal' ? 'fatal' : event.level,
    scope: event.scope,
    message: event.message,
    code,
    ...(detail ? { detail } : {}),
    ...(stack ? { stack } : {}),
    firstAt: event.ts,
    lastAt: event.ts,
    count,
    fields: rawFields,
    ...(repro ? { repro } : {}),
  };
  if (ring.length >= PARTITION_CAPS[partition]) {
    const evicted = ring.shift();
    if (partition === 'fatal' && evicted) {
      fatalByKey.delete(`${evicted.repro?.runtimeId ?? ''}|${evicted.code || evicted.message}`);
    }
  }
  ring.push(bundle);
  if (partition === 'fatal') {
    fatalByKey.set(`${String(event['runtimeId'] ?? '')}|${code || event.message}`, bundle);
  }
  if (persistHook) {
    if (isFirstInBoot || partition === 'fatal') persistHook.onBundle(bundle, isFirstInBoot);
    else persistHook.onSeen({ kind: 'seen', fingerprint, partition, scope: event.scope, message: event.message, code, at: event.ts, bootId: currentBootId });
  }
};

export const readErrorFeedSnapshot = () => ({
  bootId: currentBootId,
  sinkFailures: sinkFailureCount,
  fatal: [...fatalRing],
  fault: [...faultRing],
  rejected: [...rejectedRing],
});

export const hydrateErrorFeedBundle = (bundle: ErrorBundle): void => {
  const ring = ringOf(bundle.partition);
  const idx = ring.findIndex(item =>
    item.fingerprint === bundle.fingerprint
    && (bundle.partition !== 'fatal' || item.repro?.runtimeId === bundle.repro?.runtimeId));
  if (idx >= 0) {
    const prev = ring[idx];
    if (prev) {
      const merged: ErrorBundle = { ...prev, lastAt: bundle.lastAt, count: Math.max(prev.count, bundle.count) };
      ring[idx] = merged;
      if (bundle.partition === 'fatal') {
        fatalByKey.set(`${merged.repro?.runtimeId ?? ''}|${merged.code || merged.message}`, merged);
      } else if (bundle.partition === 'rejected') {
        rejectedCounts.set(merged.fingerprint, Math.max(rejectedCounts.get(merged.fingerprint) ?? 0, merged.count));
      } else {
        faultCounts.set(merged.fingerprint, Math.max(faultCounts.get(merged.fingerprint) ?? 0, merged.count));
      }
    }
    return;
  }
  if (ring.length >= PARTITION_CAPS[bundle.partition]) {
    const evicted = ring.shift();
    if (bundle.partition === 'fatal' && evicted) {
      fatalByKey.delete(`${evicted.repro?.runtimeId ?? ''}|${evicted.code || evicted.message}`);
    }
  }
  ring.push(bundle);
  if (bundle.partition === 'fatal') {
    fatalByKey.set(`${bundle.repro?.runtimeId ?? ''}|${bundle.code || bundle.message}`, bundle);
  } else if (bundle.partition === 'rejected') {
    rejectedCounts.set(bundle.fingerprint, Math.max(rejectedCounts.get(bundle.fingerprint) ?? 0, bundle.count));
  } else {
    faultCounts.set(bundle.fingerprint, Math.max(faultCounts.get(bundle.fingerprint) ?? 0, bundle.count));
  }
};

export const setErrorFeedPersistHook = (hook: PersistHook | null, bootId?: string): void => {
  persistHook = hook;
  if (bootId && bootId !== currentBootId) {
    currentBootId = bootId;
    seenInBoot.clear();
  }
};

let wired = false;
export const ensureErrorFeedRegistered = (): void => {
  if (wired) return;
  wired = true;
  registerLogSinkFailureHandler(() => { sinkFailureCount += 1; });
  registerUnfilteredLogSink(recordErrorFeedEvent);
};

export const resetErrorFeedForTests = (): void => {
  fatalRing.length = 0;
  rejectedRing.length = 0;
  faultRing.length = 0;
  rejectedCounts.clear();
  faultCounts.clear();
  fatalByKey.clear();
  seenInBoot.clear();
  sinkFailureCount = 0;
};
