import { storageFailure } from '../../../protocol/errors/failure-taxonomy';
/**
 * LevelDB-backed push registry + dispute-watch cursor + wake dedup store.
 *
 * Server-only. Holds opaque device tokens keyed by (chain, depository, entity,
 * tokenHash), the per-target last-scanned block cursor, and short-lived wake
 * dedup markers. No keys, no spend authority.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Level } from 'level';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../protocol/boundary-validation';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../protocol/serialization';
import { createStructuredLogger } from '../../../support/logger';
import { createSerialLock, type SerialLock } from '../sweep-health';
import { decodeStoredPushRegistration } from './registration';
import type { DisputeWakeEvent, PendingDisputeWake, StoredPushRegistration } from './types';

const DEFAULT_REGISTRATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_WAKE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_REGISTRATIONS = 10_000;
const DEFAULT_MAX_REGISTRATIONS_PER_RUNTIME = 64;
const pushStoreLog = createStructuredLogger('watchtower.push_store');

export type PushStoreStats = {
  registrationCount: number;
  invalidRegistrationCount: number;
  watchTargetCount: number;
};

/** rpcUrls are the registrants' candidates, sorted: the sweep verifies each one's chain. */
export type PushWatchTarget = {
  chainId: number;
  depositoryAddress: string;
  rpcUrls: string[];
};

type PushStoreOptions = {
  dbPath?: string;
  registrationTtlMs?: number;
  wakeTtlMs?: number;
  maxRegistrations?: number;
  maxRegistrationsPerRuntime?: number;
  now?: () => number;
};

type RegistrationCounts = { total: number; byRuntime: Map<string, number> };

type PushStoreContext = {
  dbPath: string;
  db: Level<string, string>;
  registrationTtlMs: number;
  wakeTtlMs: number;
  maxRegistrations: number;
  maxRegistrationsPerRuntime: number;
  now: () => number;
  opened: boolean;
  closed: boolean;
  openPromise: Promise<void> | null;
  closePromise: Promise<void> | null;
  /** Registry writes are read-check-write; one at a time keeps the counts exact. */
  writeLock: SerialLock;
  /** Built by one scan on the first new registration; dropped after deletes. */
  registrationCounts: RegistrationCounts | null;
};

/** Registrations are unauthenticated input: each one costs every later registry scan. */
export class PushRegistrationQuotaError extends Error {
  readonly code = 'PUSH_REGISTRATION_QUOTA_EXCEEDED';

  constructor(detail: string) {
    super(`PUSH_REGISTRATION_QUOTA_EXCEEDED:${detail}`);
    this.name = 'PushRegistrationQuotaError';
  }
}

export type PushStore = ReturnType<typeof createPushStore>;

const normTarget = (chainId: number, depository: string): string =>
  `${Math.floor(chainId)}:${String(depository).toLowerCase()}`;

const registrationKey = (registration: {
  chainId: number;
  depositoryAddress: string;
  entityId: string;
  tokenHash: string;
}): string =>
  `reg:${normTarget(registration.chainId, registration.depositoryAddress)}:${registration.entityId.toLowerCase()}:${registration.tokenHash.toLowerCase()}`;

const cursorKey = (chainId: number, depository: string): string =>
  `cursor:${normTarget(chainId, depository)}`;

const wakeKey = (key: string): string => `wake:${key}`;

const pendingWakePrefix = (chainId: number, depository: string): string =>
  `pending:${normTarget(chainId, depository)}:`;

const pendingWakeKey = (wake: PendingDisputeWake): string =>
  `${pendingWakePrefix(wake.event.chainId, wake.event.depositoryAddress)}${wake.dedupKey}`;

const requireText = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(code);
  return value;
};

const decodeWakeEventKind = (
  rawKind: unknown,
  code: string,
): DisputeWakeEvent['kind'] | undefined => {
  if (rawKind === undefined) return undefined;
  if (rawKind === 'dispute_started' || rawKind === 'board_activated') return rawKind;
  throw new Error(code);
};

const decodePendingWake = (raw: string, key: string): PendingDisputeWake => {
  const wake = requireBoundaryRecord(deserializeTaggedJson(raw), `PUSH_PENDING_WAKE_INVALID:key=${key}`);
  requireExactBoundaryKeys(wake, ['dedupKey', 'tokenHash', 'event', 'attempts', 'firstFailedAt'], [],
    `PUSH_PENDING_WAKE_FIELDS_INVALID:key=${key}`);
  const event = requireBoundaryRecord(wake['event'], `PUSH_PENDING_WAKE_EVENT_INVALID:key=${key}`);
  requireExactBoundaryKeys(
    event,
    ['chainId', 'depositoryAddress', 'sender', 'counterentity', 'nonce', 'blockNumber'],
    ['txHash', 'kind', 'entityRegistryAddress'],
    `PUSH_PENDING_WAKE_EVENT_FIELDS_INVALID:key=${key}`,
  );
  const code = `PUSH_PENDING_WAKE_INVALID:key=${key}`;
  const kind = decodeWakeEventKind(event['kind'], code);
  return {
    dedupKey: requireText(wake['dedupKey'], code),
    tokenHash: requireText(wake['tokenHash'], code),
    event: {
      ...(kind === undefined ? {} : { kind }),
      chainId: requireBoundaryInteger(event['chainId'], code, 1),
      depositoryAddress: requireText(event['depositoryAddress'], code),
      ...(event['entityRegistryAddress'] === undefined
        ? {}
        : { entityRegistryAddress: requireText(event['entityRegistryAddress'], code) }),
      sender: requireText(event['sender'], code),
      counterentity: requireText(event['counterentity'], code),
      nonce: requireBoundaryInteger(event['nonce'], code),
      blockNumber: requireBoundaryInteger(event['blockNumber'], code),
      ...(event['txHash'] === undefined ? {} : { txHash: requireText(event['txHash'], code) }),
    },
    attempts: requireBoundaryInteger(wake['attempts'], code, 1),
    firstFailedAt: requireBoundaryInteger(wake['firstFailedAt'], code),
  };
};

const openStore = async (context: PushStoreContext): Promise<void> => {
  await mkdir(dirname(context.dbPath), { recursive: true });
  if (context.closed) throw new Error('PUSH_STORE_CLOSED');
  await context.db.open();
  if (context.closed) throw new Error('PUSH_STORE_CLOSED');
  context.opened = true;
};

const ensureOpen = async (context: PushStoreContext): Promise<void> => {
  if (context.closed) throw new Error('PUSH_STORE_CLOSED');
  if (context.opened) return;
  const pending = context.openPromise ?? (context.openPromise = openStore(context));
  try {
    await pending;
  } catch (error) {
    if (context.openPromise === pending) context.openPromise = null;
    throw error;
  }
};

/**
 * Registry-wide scans serve every registration, so one undecodable row is
 * reported and skipped there instead of failing the scan for everyone.
 */
const decodeScannedRegistration = (
  key: string,
  raw: string,
  scan: 'targets' | 'unregister' | 'prune' | null,
): StoredPushRegistration | null => {
  try {
    return decodeStoredPushRegistration(raw, key);
  } catch (error) {
    if (scan) {
      pushStoreLog.error('registration.undecodable', {
        scan,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return null;
  }
};

const getStoredValue = async (
  context: PushStoreContext,
  key: string,
): Promise<string | null> => {
  return (await context.db.get(key)) ?? null;
};

const readRegistrationCounts = async (context: PushStoreContext): Promise<RegistrationCounts> => {
  if (context.registrationCounts) return context.registrationCounts;
  const counts: RegistrationCounts = { total: 0, byRuntime: new Map() };
  for await (const [key, raw] of context.db.iterator({ gte: 'reg:', lte: 'reg:\xff' })) {
    counts.total += 1;
    const registration = decodeScannedRegistration(key, String(raw), null);
    if (registration) counts.byRuntime.set(registration.runtimeId, (counts.byRuntime.get(registration.runtimeId) ?? 0) + 1);
  }
  context.registrationCounts = counts;
  return counts;
};

/** A refresh of the runtime's own row is free; a new row must fit both caps. */
const admitRegistration = async (
  context: PushStoreContext,
  runtimeId: string,
  replacedRuntimeId: string | null,
): Promise<void> => {
  if (replacedRuntimeId === runtimeId) return;
  const counts = await readRegistrationCounts(context);
  if (replacedRuntimeId === null && counts.total >= context.maxRegistrations) {
    throw new PushRegistrationQuotaError(`registrations=${counts.total}:max=${context.maxRegistrations}`);
  }
  const runtimeCount = counts.byRuntime.get(runtimeId) ?? 0;
  if (runtimeCount >= context.maxRegistrationsPerRuntime) {
    throw new PushRegistrationQuotaError(
      `runtime=${runtimeId}:registrations=${runtimeCount}:max=${context.maxRegistrationsPerRuntime}`,
    );
  }
  if (replacedRuntimeId === null) counts.total += 1;
  else counts.byRuntime.set(replacedRuntimeId, Math.max(0, (counts.byRuntime.get(replacedRuntimeId) ?? 0) - 1));
  counts.byRuntime.set(runtimeId, runtimeCount + 1);
};

const hasLiveRegistration = async (
  context: PushStoreContext,
  chainId: number,
  depository: string,
): Promise<boolean> => {
  const prefix = `reg:${normTarget(chainId, depository)}:`;
  const cutoff = context.now() - context.registrationTtlMs;
  for await (const [key, raw] of context.db.iterator({ gte: prefix, lte: `${prefix}\xff` })) {
    const registration = decodeScannedRegistration(key, String(raw), null);
    if (registration && registration.updatedAt >= cutoff) return true;
  }
  return false;
};

const unregisterTombstoneKey = (runtimeId: string, tokenHash: string): string =>
  `unreg:${String(runtimeId || '').toLowerCase()}:${String(tokenHash).toLowerCase()}`;

const readUnregisterTombstone = async (
  context: PushStoreContext,
  runtimeId: string,
  tokenHash: string,
): Promise<number> => {
  const raw = await getStoredValue(context, unregisterTombstoneKey(runtimeId, tokenHash));
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
};

const registerToken = async (
  context: PushStoreContext,
  registration: StoredPushRegistration,
): Promise<StoredPushRegistration> => {
  await ensureOpen(context);
  const tombstoneSignedAt = await readUnregisterTombstone(context, registration.runtimeId, registration.tokenHash);
  if (tombstoneSignedAt > 0 && registration.signedAt <= tombstoneSignedAt) {
    throw new Error('PUSH_REGISTRATION_STALE');
  }
  const key = registrationKey(registration);
  const existingRaw = await getStoredValue(context, key);
  const existing = existingRaw ? decodeStoredPushRegistration(existingRaw, key) : null;
  if (existing) {
    if (existing.signedAt > registration.signedAt) {
      throw new Error('PUSH_REGISTRATION_STALE');
    }
    if (existing.signedAt === registration.signedAt) {
      const sameSignedRegistration =
        existing.runtimeId === registration.runtimeId
        && existing.entityId === registration.entityId
        && existing.tokenHash === registration.tokenHash
        && existing.token === registration.token
        && existing.platform === registration.platform
        && existing.chainId === registration.chainId
        && existing.depositoryAddress === registration.depositoryAddress
        && existing.rpcUrl === registration.rpcUrl;
      if (!sameSignedRegistration) throw new Error('PUSH_REGISTRATION_REPLAY_MISMATCH');
    }
  }
  const stored: StoredPushRegistration = { ...registration, updatedAt: context.now() };
  await admitRegistration(context, registration.runtimeId, existing?.runtimeId ?? null);
  // Nobody was watched since the cursor stopped, so this registration begins at the head like the first one.
  const watched = await hasLiveRegistration(context, registration.chainId, registration.depositoryAddress);
  try {
    await context.db.batch([
      { type: 'put', key, value: serializeTaggedJson(stored) },
      ...(watched ? [] : [{ type: 'del' as const, key: cursorKey(registration.chainId, registration.depositoryAddress) }]),
    ]);
  } catch (error) {
    context.registrationCounts = null;
    throw error;
  }
  return stored;
};

const removeToken = async (
  context: PushStoreContext,
  runtimeId: string,
  tokenHash: string,
  signedAt?: number,
): Promise<number> => {
  await ensureOpen(context);
  const normalizedRuntimeId = String(runtimeId || '').toLowerCase();
  const normalizedTokenHash = String(tokenHash).toLowerCase();
  const keys: string[] = [];
  for await (const [key, raw] of context.db.iterator({ gte: 'reg:', lte: 'reg:\xff' })) {
    const registration = decodeScannedRegistration(key, String(raw), 'unregister');
    if (
      registration
      && registration.runtimeId.toLowerCase() === normalizedRuntimeId
      && registration.tokenHash.toLowerCase() === normalizedTokenHash
      // An older signed unregister within the 24h replay window must never
      // delete a newer push registration (blocks push-wake suppression attack).
      // Same-ms unregister (signedAt === registration.signedAt) matches the
      // tombstone bound (`registration.signedAt <= tombstoneSignedAt`) and wins.
      && (signedAt === undefined || registration.signedAt <= signedAt)
    ) {
      keys.push(key);
    }
  }
  const ops: Array<{ type: 'del'; key: string } | { type: 'put'; key: string; value: string }> =
    keys.map(key => ({ type: 'del' as const, key }));
  if (signedAt !== undefined && Number.isSafeInteger(signedAt) && signedAt > 0) {
    const existingTombstone = await readUnregisterTombstone(context, normalizedRuntimeId, normalizedTokenHash);
    if (signedAt > existingTombstone) {
      ops.push({ type: 'put', key: unregisterTombstoneKey(normalizedRuntimeId, normalizedTokenHash), value: String(signedAt) });
    }
  }
  if (ops.length > 0) {
    await context.db.batch(ops);
    if (keys.length > 0) context.registrationCounts = null;
  }
  return keys.length;
};

const listRegistrationsForTarget = async (
  context: PushStoreContext,
  chainId: number,
  depository: string,
): Promise<StoredPushRegistration[]> => {
  await ensureOpen(context);
  const prefix = `reg:${normTarget(chainId, depository)}:`;
  const cutoff = context.now() - context.registrationTtlMs;
  const registrations: StoredPushRegistration[] = [];
  for await (const [key, raw] of context.db.iterator({ gte: prefix, lte: `${prefix}\xff` })) {
    const registration = decodeStoredPushRegistration(String(raw), key);
    if (Number(registration.updatedAt || 0) >= cutoff) registrations.push(registration);
  }
  return registrations;
};

const listWatchTargets = async (
  context: PushStoreContext,
): Promise<PushWatchTarget[]> => {
  await ensureOpen(context);
  const cutoff = context.now() - context.registrationTtlMs;
  // The newest unauthenticated registration used to pick the RPC for the whole
  // jurisdiction; now every registrant's URL is only a candidate.
  const targets = new Map<string, { chainId: number; depositoryAddress: string; rpcUrls: Set<string> }>();
  for await (const [storageKey, raw] of context.db.iterator({ gte: 'reg:', lte: 'reg:\xff' })) {
    const registration = decodeScannedRegistration(storageKey, String(raw), 'targets');
    if (!registration || registration.updatedAt < cutoff) continue;
    const key = normTarget(registration.chainId, registration.depositoryAddress);
    const target = targets.get(key) ?? {
      chainId: registration.chainId,
      depositoryAddress: registration.depositoryAddress.toLowerCase(),
      rpcUrls: new Set<string>(),
    };
    target.rpcUrls.add(registration.rpcUrl);
    targets.set(key, target);
  }
  return [...targets.values()].map(target => ({ ...target, rpcUrls: [...target.rpcUrls].sort() }));
};

const getCursor = async (
  context: PushStoreContext,
  chainId: number,
  depository: string,
): Promise<number | null> => {
  await ensureOpen(context);
  const raw = await getStoredValue(context, cursorKey(chainId, depository));
  if (raw === null) return null;
  const parsed = Number(raw);
  if (String(raw).trim() === '' || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw storageFailure('PUSH_CURSOR_INVALID');
  }
  return parsed;
};

const setCursor = async (
  context: PushStoreContext,
  chainId: number,
  depository: string,
  blockNumber: number,
): Promise<void> => {
  await ensureOpen(context);
  await context.db.put(cursorKey(chainId, depository), String(Math.max(0, Math.floor(blockNumber))));
};

const wasRecentlyWoken = async (
  context: PushStoreContext,
  key: string,
): Promise<boolean> => {
  await ensureOpen(context);
  const raw = await getStoredValue(context, wakeKey(key));
  if (raw === null) return false;
  const timestamp = Number(raw);
  return Number.isFinite(timestamp) && context.now() - timestamp < context.wakeTtlMs;
};

const markWoken = async (
  context: PushStoreContext,
  key: string,
  timestamp: number,
): Promise<void> => {
  await ensureOpen(context);
  await context.db.put(wakeKey(key), String(Math.max(0, Math.floor(timestamp))));
};

const listPendingWakes = async (
  context: PushStoreContext,
  chainId: number,
  depository: string,
): Promise<PendingDisputeWake[]> => {
  await ensureOpen(context);
  const prefix = pendingWakePrefix(chainId, depository);
  const wakes: PendingDisputeWake[] = [];
  for await (const [key, raw] of context.db.iterator({ gte: prefix, lte: `${prefix}\xff` })) {
    wakes.push(decodePendingWake(String(raw), key));
  }
  return wakes;
};

const getStats = async (context: PushStoreContext): Promise<PushStoreStats> => {
  await ensureOpen(context);
  let registrationCount = 0;
  let invalidRegistrationCount = 0;
  const targets = new Set<string>();
  for await (const [key, raw] of context.db.iterator({ gte: 'reg:', lte: 'reg:\xff' })) {
    registrationCount += 1;
    const registration = decodeScannedRegistration(key, String(raw), null);
    if (!registration) invalidRegistrationCount += 1;
    else targets.add(normTarget(registration.chainId, registration.depositoryAddress));
  }
  return { registrationCount, invalidRegistrationCount, watchTargetCount: targets.size };
};

const pruneExpired = async (
  context: PushStoreContext,
): Promise<{ deleted: number }> => {
  await ensureOpen(context);
  const registrationCutoff = context.now() - context.registrationTtlMs;
  const wakeCutoff = context.now() - context.wakeTtlMs;
  const keys: string[] = [];
  for await (const [key, raw] of context.db.iterator()) {
    if (key.startsWith('reg:')) {
      const registration = decodeScannedRegistration(key, String(raw), 'prune');
      if (registration && Number(registration.updatedAt || 0) < registrationCutoff) keys.push(key);
    } else if (key.startsWith('wake:')) {
      const timestamp = Number(raw);
      if (Number.isFinite(timestamp) && timestamp < wakeCutoff) keys.push(key);
    } else if (key.startsWith('pending:')) {
      // Retries end the item; this only collects one whose target stopped being swept.
      if (decodePendingWake(String(raw), key).firstFailedAt < wakeCutoff) keys.push(key);
    } else if (key.startsWith('unreg:')) {
      // Unregister tombstones only guard against replaying stale registrations within registrationTtlMs.
      const signedAt = Number(raw);
      if (Number.isFinite(signedAt) && signedAt < registrationCutoff) keys.push(key);
    }
  }
  if (keys.length > 0) {
    await context.db.batch(keys.map(key => ({ type: 'del' as const, key })));
    context.registrationCounts = null;
  }
  return { deleted: keys.length };
};

const closeStore = async (context: PushStoreContext): Promise<void> => {
  if (context.closePromise) return context.closePromise;
  context.closed = true;
  context.closePromise = (async () => {
    if (context.openPromise) await context.openPromise.catch(() => {});
    await context.writeLock(async () => {});
    context.opened = false;
    context.openPromise = null;
    await context.db.close();
  })();
  return context.closePromise;
};

export const createPushStore = (options: PushStoreOptions = {}) => {
  const dbPath = options.dbPath || join(process.cwd(), 'data', 'push');
  const context: PushStoreContext = {
    dbPath,
    db: new Level<string, string>(dbPath, { valueEncoding: 'utf8' }),
    registrationTtlMs: Math.max(
      60_000,
      Math.floor(Number(options.registrationTtlMs ?? DEFAULT_REGISTRATION_TTL_MS)),
    ),
    wakeTtlMs: Math.max(60_000, Math.floor(Number(options.wakeTtlMs ?? DEFAULT_WAKE_TTL_MS))),
    maxRegistrations: Math.max(1, Math.floor(Number(options.maxRegistrations ?? DEFAULT_MAX_REGISTRATIONS))),
    maxRegistrationsPerRuntime: Math.max(
      1,
      Math.floor(Number(options.maxRegistrationsPerRuntime ?? DEFAULT_MAX_REGISTRATIONS_PER_RUNTIME)),
    ),
    now: options.now || Date.now,
    opened: false,
    closed: false,
    openPromise: null,
    closePromise: null,
    writeLock: createSerialLock(),
    registrationCounts: null,
  };
  return {
    dbPath,
    registerToken: (registration: StoredPushRegistration) =>
      context.writeLock(() => registerToken(context, registration)),
    removeToken: (runtimeId: string, tokenHash: string, signedAt?: number) =>
      context.writeLock(() => removeToken(context, runtimeId, tokenHash, signedAt)),
    listRegistrationsForTarget: (chainId: number, depository: string) =>
      listRegistrationsForTarget(context, chainId, depository),
    listWatchTargets: () => listWatchTargets(context),
    getCursor: (chainId: number, depository: string) => getCursor(context, chainId, depository),
    setCursor: (chainId: number, depository: string, blockNumber: number) =>
      setCursor(context, chainId, depository, blockNumber),
    wasRecentlyWoken: (key: string) => wasRecentlyWoken(context, key),
    markWoken: (key: string, timestamp: number) => markWoken(context, key, timestamp),
    listPendingWakes: (chainId: number, depository: string) => listPendingWakes(context, chainId, depository),
    savePendingWake: async (wake: PendingDisputeWake) => {
      await ensureOpen(context);
      await context.db.put(pendingWakeKey(wake), serializeTaggedJson(wake));
    },
    deletePendingWake: async (wake: PendingDisputeWake) => {
      await ensureOpen(context);
      await context.db.del(pendingWakeKey(wake));
    },
    getStats: () => getStats(context),
    pruneExpired: () => context.writeLock(() => pruneExpired(context)),
    close: () => closeStore(context),
  };
};
