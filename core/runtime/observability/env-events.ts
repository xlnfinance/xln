import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import { safeStringify } from '../../protocol/serialization';
import { keccakBytesHash } from '../../protocol/crypto/keccak-text';
import { redactTelemetryValue } from '../../support/telemetry-redaction';
/**
 * XLN Event Emission System (EVM-style)
 *
 * Attaches event emission methods to RuntimeReplica (like Ethereum blocks have logs).
 * Events are buffered only for the active Runtime frame. After the
 * authoritative WAL commit, deterministic env.emit facts are copied into a
 * disposable history view. RuntimeFrame itself never stores activity logs.
 *
 * Usage:
 *   env.info('consensus', 'Frame committed', { entityId, height });
 *   env.emit('FrameCommitted', { entityId, height, hash });
 */

import type { RuntimeOverlayRecord } from '../../types/account';
import type {
  EntityCandidateEffect,
  EntityReplica,
  EntityState,
} from '../../entity/types';
import type { RuntimeReplica } from '../types';
import type { LogCategory, FrameLogEntry } from '../../types/logging';

import { storageOverlayRecordKey } from '../../protocol/state/overlay';
import { invalidateEntityAccountCommitment } from '../../entity/consensus/state-root';

const getLogState = (env: RuntimeReplica) => {
  if (!env.infrastructure) env.infrastructure = {};
  if (!env.infrastructure.logState) {
    env.infrastructure.logState = { nextId: 0, mirrorToConsole: true };
  }
  return env.infrastructure.logState;
};

const getFrameEvents = (env: RuntimeReplica): FrameLogEntry[] => {
  if (!env.infrastructure) env.infrastructure = {};
  if (!env.infrastructure.frameEvents) env.infrastructure.frameEvents = [];
  return env.infrastructure.frameEvents;
};

/** Read a detached copy so callers cannot mutate the active frame buffer. */
export const readRuntimeFrameEvents = (env: RuntimeReplica): FrameLogEntry[] =>
  structuredClone(getFrameEvents(env));

/** Zero-clone read-only view of deep-frozen frame entries for internal hot-path consumers. */
export const readRuntimeFrameEventsReadonly = (env: RuntimeReplica): readonly FrameLogEntry[] =>
  getFrameEvents(env).slice();

/** O(1) count of buffered frame events without copying entries. */
export const getRuntimeFrameEventCount = (env: RuntimeReplica): number =>
  getFrameEvents(env).length;

/**
 * Peers cause warnings and errors, and only a commit empties the two buffers that hold them. A quiet hub commits
 * rarely, so both together keep a fixed amount; the console still prints every line. Facts from `env.emit` are the
 * work of the frame itself and are never dropped.
 */
const MAX_KEPT_DIAGNOSTICS = 1_000;
const MAX_KEPT_DIAGNOSTIC_BYTES = 1024 * 1024;

type Diagnostic = Pick<FrameLogEntry, 'message' | 'entityId' | 'data'>;

const diagnosticBytes = ({ message, entityId, data }: Diagnostic): number =>
  encodeCanonicalConsensusBytes([message, entityId ?? null, data ?? null]).byteLength;

const getDiagnosticAllowance = (env: RuntimeReplica) =>
  getLogState(env).diagnostics ??= { kept: 0, bytes: 0, dropped: 0 };

const keepDiagnostic = (env: RuntimeReplica, diagnostic: Diagnostic): boolean => {
  const allowance = getDiagnosticAllowance(env);
  const bytes = diagnosticBytes(diagnostic);
  if (allowance.kept >= MAX_KEPT_DIAGNOSTICS || allowance.bytes + bytes > MAX_KEPT_DIAGNOSTIC_BYTES) {
    allowance.dropped += 1;
    return false;
  }
  allowance.kept += 1;
  allowance.bytes += bytes;
  return true;
};

/** Remove only events produced after a known frame boundary. */
export const truncateRuntimeFrameEvents = (env: RuntimeReplica, length: number): void => {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new Error(`RUNTIME_FRAME_EVENT_LENGTH_INVALID:${String(length)}`);
  }
  const allowance = getDiagnosticAllowance(env);
  for (const removed of getFrameEvents(env).splice(length)) {
    if (removed.level === 'info') continue;
    allowance.kept -= 1;
    allowance.bytes -= diagnosticBytes(removed);
  }
};

/** Clear a frame buffer after durable commit, recovery, or an explicit scenario reset. */
export const clearRuntimeFrameEvents = (env: RuntimeReplica): void => {
  getFrameEvents(env).length = 0;
  delete getLogState(env).diagnostics;
};

const MAX_CLEAN_LOGS = 2000;

const getCleanLogBuffer = (env: RuntimeReplica): string[] => {
  if (!env.infrastructure) env.infrastructure = {};
  if (!env.infrastructure.cleanLogs) env.infrastructure.cleanLogs = [];
  return env.infrastructure.cleanLogs;
};

const pad2 = (value: number): string => (value < 10 ? `0${value}` : String(value));
/** `HH:MM:SS.mmm` local time; `toLocaleTimeString` costs a locale lookup per log line. */
const cleanLogTimestamp = (): string => {
  const now = new Date();
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')}`;
};

const addCleanLog = (env: RuntimeReplica, level: string, msg: string): void => {
  const ts = cleanLogTimestamp();
  const buffer = getCleanLogBuffer(env);
  buffer.push(`[${ts}] ${level}: ${msg}`);
  if (buffer.length > MAX_CLEAN_LOGS) buffer.shift();
};

const forwardDebugEvent = (env: RuntimeReplica, payload: Record<string, unknown>): boolean => {
  const p2p = env.infrastructure?.p2p as { sendDebugEvent?: (data: unknown) => boolean } | undefined;
  try {
    return p2p?.sendDebugEvent?.(payload) === true;
  } catch (error) {
    console.warn('[runtime-audit] debug event delivery failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
};

const getPendingAuditEvents = (env: RuntimeReplica): Map<string, Record<string, unknown>> => {
  if (!env.infrastructure) env.infrastructure = {};
  if (!env.infrastructure.pendingAuditEvents) env.infrastructure.pendingAuditEvents = new Map();
  return env.infrastructure.pendingAuditEvents;
};

const queuePendingAuditEvent = (env: RuntimeReplica, payload: Record<string, unknown>): void => {
  const pending = getPendingAuditEvents(env);
  const key = keccakBytesHash(encodeCanonicalConsensusBytes(payload));
  if (!pending.has(key)) pending.set(key, structuredClone(payload));
};

const throwReadonlyFrameMutation = (): never => {
  throw new TypeError('FRAME_EVENT_COLLECTION_READONLY');
};

const deepFreezeFrameValue = <T>(value: T): T => {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value) || Object.isFrozen(value)) {
    return value;
  }
  if (value instanceof Map) {
    Object.defineProperties(value, {
      set: { value: throwReadonlyFrameMutation, configurable: false, writable: false },
      delete: { value: throwReadonlyFrameMutation, configurable: false, writable: false },
      clear: { value: throwReadonlyFrameMutation, configurable: false, writable: false },
    });
    Object.freeze(value);
    for (const [k, v] of value.entries()) {
      deepFreezeFrameValue(k);
      deepFreezeFrameValue(v);
    }
    return value;
  }
  if (value instanceof Set) {
    Object.defineProperties(value, {
      add: { value: throwReadonlyFrameMutation, configurable: false, writable: false },
      delete: { value: throwReadonlyFrameMutation, configurable: false, writable: false },
      clear: { value: throwReadonlyFrameMutation, configurable: false, writable: false },
    });
    Object.freeze(value);
    for (const item of value.values()) deepFreezeFrameValue(item);
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeFrameValue(item);
  } else {
    for (const entry of Object.values(value)) deepFreezeFrameValue(entry);
  }
  return value;
};

const appendFrameLog = (
  env: RuntimeReplica,
  entry: Omit<FrameLogEntry, 'id' | 'timestamp'>,
  cleanLevel: string,
): void => {
  const logState = getLogState(env);
  // One clone at ingestion so downstream commit, metrics, and disposable activity
  // view share deeply immutable entries without 5x per-frame structuredClone churn (P0-4).
  const cloned = structuredClone({
    id: logState.nextId++,
    timestamp: env.state.timestamp,
    ...entry,
  });
  getFrameEvents(env).push(deepFreezeFrameValue(cloned));
  addCleanLog(env, cleanLevel, entry.message);
};

const queueStructuredAuditEvent = (
  env: RuntimeReplica,
  level: 'info' | 'warn' | 'error',
  category: LogCategory,
  message: string,
  data?: Record<string, unknown>,
  entityId?: string,
): void => {
  queuePendingAuditEvent(env, {
    level,
    category,
    message,
    ...(entityId === undefined ? {} : { entityId }),
    ...(data === undefined ? {} : { data }),
    runtimeId: env.runtimeId,
    at: env.state.timestamp,
  });
};

const attachStructuredLogger =
  (env: RuntimeReplica, level: 'info' | 'warn' | 'error', cleanLevel: 'INFO' | 'WARN' | 'ERR') =>
  (category: LogCategory, message: string, data?: Record<string, unknown>, entityId?: string): void => {
    const safeData = data ? (redactTelemetryValue(data) as Record<string, unknown>) : undefined;
    const safeMessage = redactTelemetryValue(message) as string;
    if (level === 'warn') console.warn(`[${category}]`, safeMessage, safeData || '');
    if (level === 'error') console.error(`[${category}]`, safeMessage, safeData || '');
    const entry = { level, category, message: safeMessage, ...(entityId && { entityId }), ...(safeData && { data: safeData }) };
    if (level === 'info' || !keepDiagnostic(env, entry)) {
      addCleanLog(env, cleanLevel, safeMessage);
      return;
    }
    appendFrameLog(env, entry, cleanLevel);
    queueStructuredAuditEvent(env, level, category, safeMessage, safeData, entityId);
  };

const MAX_AUDIT_RETRY_EVENTS = 256;
const MAX_AUDIT_RETRY_BYTES = 256 * 1024;

const getAuditRetryEvents = (env: RuntimeReplica): Map<string, Record<string, unknown>> => {
  if (!env.infrastructure) env.infrastructure = {};
  if (!env.infrastructure.auditRetryEvents) env.infrastructure.auditRetryEvents = new Map();
  return env.infrastructure.auditRetryEvents;
};

const estimateAuditEntryBytes = (entry: Record<string, unknown>): number => {
  try {
    return safeStringify(entry).length;
  } catch {
    return 1024;
  }
};

const enqueueAuditRetryBounded = (
  env: RuntimeReplica,
  pending: ReadonlyMap<string, Record<string, unknown>>,
): void => {
  const retry = getAuditRetryEvents(env);
  let totalBytes = 0;
  for (const existing of retry.values()) totalBytes += estimateAuditEntryBytes(existing);
  for (const [key, value] of pending.entries()) {
    const existing = retry.get(key);
    if (existing !== undefined) {
      totalBytes -= estimateAuditEntryBytes(existing);
      retry.delete(key);
    }
    const addedBytes = estimateAuditEntryBytes(value);
    retry.set(key, value);
    totalBytes += addedBytes;
    while (retry.size > MAX_AUDIT_RETRY_EVENTS || (retry.size > 1 && totalBytes > MAX_AUDIT_RETRY_BYTES)) {
      const oldest = retry.keys().next().value;
      if (oldest === undefined) break;
      const oldestEntry = retry.get(oldest);
      if (oldestEntry !== undefined) totalBytes -= estimateAuditEntryBytes(oldestEntry);
      retry.delete(oldest);
    }
  }
};

export const flushPendingAuditEvents = (env: RuntimeReplica): void => {
  const dropped = env.infrastructure?.logState?.diagnostics?.dropped;
  if (dropped) queueStructuredAuditEvent(env, 'warn', 'system', 'DIAGNOSTICS_DROPPED', { dropped });
  const pending = env.infrastructure?.pendingAuditEvents;
  const retry = env.infrastructure?.auditRetryEvents;
  const hasPending = pending instanceof Map && pending.size > 0;
  const hasRetry = retry instanceof Map && retry.size > 0;
  if (!hasPending && !hasRetry) return;
  const combined: Record<string, unknown>[] = [];
  if (hasRetry) combined.push(...retry.values());
  if (hasPending) {
    for (const [key, value] of pending.entries()) {
      if (hasRetry && retry.has(key)) continue;
      combined.push(value);
    }
  }
  // One signed relay frame per Runtime frame. On failed delivery, retain a
  // strictly bounded FIFO retry buffer outside clearPendingAuditEvents.
  const delivered = forwardDebugEvent(env, { code: 'RUNTIME_AUDIT_BATCH', events: combined });
  if (delivered) {
    if (hasRetry) retry.clear();
    if (hasPending) pending.clear();
    return;
  }
  if (hasPending) {
    enqueueAuditRetryBounded(env, pending);
    pending.clear();
  }
};

export const clearPendingAuditEvents = (env: RuntimeReplica): void => {
  const pending = env.infrastructure?.pendingAuditEvents;
  if (!(pending instanceof Map) || pending.size === 0) return;
  pending.clear();
};

const getOverlay = (env: RuntimeReplica): Map<string, RuntimeOverlayRecord> => {
  if (!(env.overlay instanceof Map)) env.overlay = new Map();
  return env.overlay;
};

const pushOverlayRecord = (env: RuntimeReplica, record: RuntimeOverlayRecord): void => {
  const overlay = getOverlay(env);
  const key = storageOverlayRecordKey(record);
  overlay.set(key, record);

  const infrastructure = env.infrastructure ?? (env.infrastructure = {});
  const currentMarks = infrastructure.currentStorageOverlayMarks instanceof Map
    ? infrastructure.currentStorageOverlayMarks
    : (infrastructure.currentStorageOverlayMarks = new Map());
  currentMarks.set(key, { ...record });
};

const markStorageEntityDirty = (env: RuntimeReplica, entityId: string): void => {
  const normalized = String(entityId || '').toLowerCase();
  if (!normalized) return;
  const record: RuntimeOverlayRecord = { family: 'entity', entityId: normalized };
  pushOverlayRecord(env, record);
};

const markStorageAccountDirty = (env: RuntimeReplica, entityId: string, counterpartyId: string): void => {
  const normalizedEntityId = String(entityId || '').toLowerCase();
  const normalizedCounterpartyId = String(counterpartyId || '').toLowerCase();
  if (!normalizedEntityId || !normalizedCounterpartyId) return;
  for (const replica of env.state.eReplicas.values()) {
    if (replica.entityId.toLowerCase() === normalizedEntityId) {
      invalidateEntityAccountCommitment(replica.state, normalizedCounterpartyId);
    }
  }
  const record: RuntimeOverlayRecord = {
    family: 'account',
    entityId: normalizedEntityId,
    counterpartyId: normalizedCounterpartyId,
  };
  pushOverlayRecord(env, record);
};

const markStorageBookDirty = (env: RuntimeReplica, entityId: string, pairId: string, deleted = false): void => {
  const normalizedEntityId = String(entityId || '').toLowerCase();
  const normalizedPairId = String(pairId || '').trim();
  if (!normalizedEntityId || !normalizedPairId) return;
  const record: RuntimeOverlayRecord = {
    family: 'book',
    entityId: normalizedEntityId,
    pairId: normalizedPairId,
    ...(deleted ? { deleted: true } : {}),
  };
  pushOverlayRecord(env, record);
};

export const applyRuntimeStorageChanges = (env: RuntimeReplica, changes: readonly RuntimeOverlayRecord[]): void => {
  for (const change of changes) {
    if (change.family === 'entity') {
      markStorageEntityDirty(env, change.entityId);
    } else if (change.family === 'account') {
      markStorageAccountDirty(env, change.entityId, change.counterpartyId);
    } else {
      markStorageBookDirty(env, change.entityId, change.pairId, change.deleted === true);
    }
  }
};

const applyEntityStorageChanges = (
  state: EntityState,
  changes: readonly RuntimeOverlayRecord[],
): void => {
  for (const change of changes) {
    if (change.family === 'account' && change.entityId.toLowerCase() === state.entityId.toLowerCase()) {
      invalidateEntityAccountCommitment(state, change.counterpartyId);
    }
  }
};

export const applyStorageChanges = (
  env: RuntimeReplica,
  state: EntityState,
  changes: readonly RuntimeOverlayRecord[],
): void => {
  applyEntityStorageChanges(state, changes);
  applyRuntimeStorageChanges(env, changes);
};

export const publishEntityCandidateEffects = (
  env: RuntimeReplica,
  sourceReplica: EntityReplica | null,
  effects: readonly EntityCandidateEffect[],
): void => {
  const resolveCommittedReplica = (
    effect: Extract<EntityCandidateEffect, { kind: 'entityFrameCommitted' }>,
  ): EntityReplica => {
    if (
      !sourceReplica
      || sourceReplica.entityId.toLowerCase() !== effect.entityId.toLowerCase()
      || sourceReplica.signerId.toLowerCase() !== effect.signerId.toLowerCase()
    ) {
      throw new Error(
        `ENTITY_FRAME_COMMIT_REPLICA_MISSING:entity=${effect.entityId}:signer=${effect.signerId}`,
      );
    }
    return sourceReplica;
  };

  for (const effect of effects) {
    if (effect.kind === 'entityFrameCommitted') {
      resolveCommittedReplica(effect);
      applyRuntimeStorageChanges(env, [{ family: 'entity', entityId: effect.entityId }]);
    } else if (effect.kind === 'accountFrameCommitted') {
      applyRuntimeStorageChanges(env, [{
        family: 'account',
        entityId: effect.entityId,
        counterpartyId: effect.counterpartyId,
      }]);
    } else if (effect.kind === 'runtimeEvent') {
      env.emit(effect.eventName, effect.data);
    } else if (effect.kind === 'debug') {
      // Informational candidate traces (currently REB_STEP) are local
      // diagnostics, not a second network event stream. Relay only actionable
      // audit levels; committed machine facts are already bound to the Runtime WAL.
      if (effect.payload['level'] !== 'warn' && effect.payload['level'] !== 'error') continue;
      queuePendingAuditEvent(env, effect.payload);
    } else {
      const unhandled: never = effect;
      throw new Error(`ENTITY_CANDIDATE_EFFECT_UNHANDLED:${String(unhandled)}`);
    }
  }
};

export const dropOverlay = (env: RuntimeReplica, keys: readonly string[]): void => {
  const pending = env.overlay;
  if (!(pending instanceof Map) || pending.size === 0) return;
  for (const key of keys) pending.delete(key);
};

/**
 * Create event emission methods for an environment.
 * Called once during env creation (createEmptyEnv).
 */
export function attachEventEmitters(env: RuntimeReplica): void {
  env.log = (message: string) => {
    addCleanLog(env, 'LOG', message);
  };

  env.info = attachStructuredLogger(env, 'info', 'INFO');
  env.warn = attachStructuredLogger(env, 'warn', 'WARN');
  env.error = attachStructuredLogger(env, 'error', 'ERR');

  env.emit = (eventName: string, data: Record<string, unknown>) => {
    appendFrameLog(
      env,
      {
        level: 'info',
        category: 'system',
        message: eventName,
        data,
      },
      'EVENT',
    );
    // The active-frame buffer is consumed after the authoritative WAL commit.
    // Only this env.emit shape enters the disposable activity view; explicit
    // warn/error and candidate debug effects stay on the relay audit lane.
  };
}
