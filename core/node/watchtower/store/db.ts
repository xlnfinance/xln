import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Level } from 'level';
import { Wallet, ethers } from 'ethers';
import { CodedError } from '../../../protocol/errors/coded-error';
import { serializeTaggedJson } from '../../../protocol/serialization';
import type {
  StoredLookupDoc,
  StoredTowerMetaStats,
  WatchtowerStoreContext,
  WatchtowerStoreOptions,
} from './types';
import {
  decodeStoredLookupDoc,
  decodeStoredMetaStats,
  decodeWatchtowerStoredValue,
} from './decode';

const DEFAULT_MAX_BUNDLES = 3;
const DEFAULT_MAX_STORED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_LOOKUP_KEYS = 10_000;
const DEFAULT_MAX_TOTAL_STORED_BYTES = 1024 * 1024 * 1024;
const DEFAULT_RECEIPT_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const STATS_CACHE_TTL_MS = 5_000;
export const META_STATS_KEY = 'meta:stats:v1';

export class WatchtowerGlobalQuotaError extends Error {
  readonly code = 'TOWER_GLOBAL_QUOTA_EXCEEDED';

  constructor(detail: string) {
    super(`TOWER_GLOBAL_QUOTA_EXCEEDED:${detail}`);
    this.name = 'WatchtowerGlobalQuotaError';
  }
}

export class WatchtowerIpNewKeyQuotaError extends Error {
  readonly code = 'TOWER_IP_NEW_KEY_QUOTA_EXCEEDED';

  constructor() {
    super('TOWER_IP_NEW_KEY_QUOTA_EXCEEDED');
    this.name = 'WatchtowerIpNewKeyQuotaError';
  }
}

export const normalizeLookupKey = (lookupKey: unknown): string => {
  const normalized = String(lookupKey || '')
    .trim()
    .toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`TOWER_LOOKUP_KEY_INVALID: ${String(lookupKey)}`);
  }
  return normalized;
};

export const emptyStoredDoc = (lookupKey: string): StoredLookupDoc => ({
  lookupKey,
  runtimeId: '',
  updatedAt: 0,
  receipts: [],
  bundles: [],
});

export const computeStoredLookupBytes = (doc: StoredLookupDoc): number =>
  Buffer.byteLength(serializeTaggedJson(doc), 'utf8');

export const createWatchtowerStoreContext = (options: WatchtowerStoreOptions = {}): WatchtowerStoreContext => {
  const towerId = String(options.towerId || 'xln-watchtower').trim() || 'xln-watchtower';
  const dbPath = options.dbPath || join(process.cwd(), 'data', 'watchtower');
  const maxBundlesPerLookupKey = Math.max(
    2,
    Math.min(8, Math.floor(Number(options.maxBundlesPerLookupKey ?? DEFAULT_MAX_BUNDLES))),
  );
  const maxStoredBytesPerLookupKey = Math.max(
    1024,
    Math.floor(Number(options.maxStoredBytesPerLookupKey ?? DEFAULT_MAX_STORED_BYTES)),
  );
  const maxLookupKeys = Math.max(1, Math.floor(Number(options.maxLookupKeys ?? DEFAULT_MAX_LOOKUP_KEYS)));
  const maxTotalStoredBytes = Math.max(
    maxStoredBytesPerLookupKey,
    Math.floor(Number(options.maxTotalStoredBytes ?? DEFAULT_MAX_TOTAL_STORED_BYTES)),
  );
  const receiptTtlMs = Math.max(60_000, Math.floor(Number(options.receiptTtlMs ?? DEFAULT_RECEIPT_TTL_MS)));
  const allowDeterministicTestKey =
    process.env['NODE_ENV'] === 'test' ||
    process.env['XLN_LOCAL_SIMULATION'] === 'true' ||
    process.env['USE_ANVIL'] === 'true';
  const configuredPrivateKey = String(options.towerPrivateKey || process.env['XLN_WATCHTOWER_PRIVATE_KEY'] || '').trim();
  if (!configuredPrivateKey && !allowDeterministicTestKey) {
    throw new Error('WATCHTOWER_PRIVATE_KEY_REQUIRED');
  }
  const towerPrivateKey = configuredPrivateKey || ethers.keccak256(ethers.toUtf8Bytes(`xln:watchtower:${towerId}`));
  return {
    towerId,
    dbPath,
    maxBundlesPerLookupKey,
    maxStoredBytesPerLookupKey,
    maxLookupKeys,
    maxTotalStoredBytes,
    receiptTtlMs,
    now: options.now || (() => Date.now()),
    signer: new Wallet(towerPrivateKey),
    db: new Level<string, string>(dbPath, { valueEncoding: 'utf8' }),
    opened: false,
    closed: false,
    openPromise: null,
    closePromise: null,
    cachedStats: null,
    lookupUsage: null,
    appointmentWriteQueue: Promise.resolve(),
  };
};

export const ensureWatchtowerStoreOpen = async (context: WatchtowerStoreContext): Promise<void> => {
  if (context.closed) throw new Error('WATCHTOWER_STORE_CLOSED');
  if (context.opened) return;
  const pending = context.openPromise ?? (context.openPromise = (async () => {
    await mkdir(dirname(context.dbPath), { recursive: true });
    if (context.closed) throw new Error('WATCHTOWER_STORE_CLOSED');
    await context.db.open();
    if (context.closed) throw new Error('WATCHTOWER_STORE_CLOSED');
    context.opened = true;
  })());
  try {
    await pending;
  } catch (error) {
    if (context.openPromise === pending) context.openPromise = null;
    throw error;
  }
};

export const closeWatchtowerStore = async (context: WatchtowerStoreContext): Promise<void> => {
  if (context.closePromise) return context.closePromise;
  context.closed = true;
  context.closePromise = (async () => {
    if (context.openPromise) await context.openPromise.catch(() => {});
    // Drain chained writes until no further write was enqueued while waiting.
    while (true) {
      const queue = context.appointmentWriteQueue;
      await queue;
      if (context.appointmentWriteQueue === queue) break;
    }
    context.opened = false;
    context.openPromise = null;
    // Always close LevelDB to release LOCK/FD even when auto-open started in constructor.
    await context.db.close();
  })();
  return context.closePromise;
};

export const invalidateWatchtowerStats = (context: WatchtowerStoreContext): void => {
  context.cachedStats = null;
};

export const lookupKeyFor = (lookupKey: string): string => `lookup:${normalizeLookupKey(lookupKey)}`;

export const runSerializedAppointmentWrite = async <T>(
  context: WatchtowerStoreContext,
  operation: () => Promise<T>,
): Promise<T> => {
  const predecessor = context.appointmentWriteQueue;
  let release = (): void => undefined;
  context.appointmentWriteQueue = new Promise<void>(resolve => { release = resolve; });
  await predecessor;
  try {
    return await operation();
  } finally {
    release();
  }
};

const readLookupUsage = async (
  context: WatchtowerStoreContext,
): Promise<NonNullable<WatchtowerStoreContext['lookupUsage']>> => {
  if (context.lookupUsage) return context.lookupUsage;
  await ensureWatchtowerStoreOpen(context);
  const bytesByKey = new Map<string, number>();
  let totalStoredBytes = 0;
  for await (const [key, raw] of context.db.iterator({ gte: 'lookup:', lte: 'lookup:\xff' })) {
    const bytes = Buffer.byteLength(String(raw), 'utf8');
    bytesByKey.set(String(key), bytes);
    totalStoredBytes += bytes;
  }
  context.lookupUsage = { bytesByKey, totalStoredBytes };
  return context.lookupUsage;
};

const reserveWatchtowerQuota = async (
  context: WatchtowerStoreContext,
  storageKey: string,
  storedBytes: number,
): Promise<void> => {
  if (storedBytes > context.maxStoredBytesPerLookupKey) {
    throw new CodedError(
      'TOWER_QUOTA_EXCEEDED',
      `TOWER_QUOTA_EXCEEDED: bytes=${storedBytes} max=${context.maxStoredBytesPerLookupKey}`,
    );
  }
  const usage = await readLookupUsage(context);
  const previousBytes = usage.bytesByKey.get(storageKey) ?? 0;
  const nextLookupCount = usage.bytesByKey.size + (previousBytes === 0 ? 1 : 0);
  const nextTotalStoredBytes = usage.totalStoredBytes - previousBytes + storedBytes;
  if (nextLookupCount > context.maxLookupKeys) {
    throw new WatchtowerGlobalQuotaError(`lookupKeys=${nextLookupCount}:max=${context.maxLookupKeys}`);
  }
  if (nextTotalStoredBytes > context.maxTotalStoredBytes && storedBytes > previousBytes) {
    throw new WatchtowerGlobalQuotaError(
      `storedBytes=${nextTotalStoredBytes}:max=${context.maxTotalStoredBytes}`,
    );
  }
};

/** One counted record. It is flushed to disk before the caller signs or reports anything about it. */
const putWithinWatchtowerQuota = async (
  context: WatchtowerStoreContext,
  storageKey: string,
  serialized: string,
): Promise<void> => {
  const storedBytes = Buffer.byteLength(serialized, 'utf8');
  await reserveWatchtowerQuota(context, storageKey, storedBytes);
  await context.db.put(storageKey, serialized, { sync: true });
  const usage = await readLookupUsage(context);
  usage.totalStoredBytes += storedBytes - (usage.bytesByKey.get(storageKey) ?? 0);
  usage.bytesByKey.set(storageKey, storedBytes);
  invalidateWatchtowerStats(context);
};

const emptyMetaStats = (): StoredTowerMetaStats => ({ actionReceiptCount: 0 });

export const readMetaStats = async (context: WatchtowerStoreContext): Promise<StoredTowerMetaStats> => {
  await ensureWatchtowerStoreOpen(context);
  const raw = await context.db.get(META_STATS_KEY);
  return raw === undefined
    ? emptyMetaStats()
    : decodeWatchtowerStoredValue('meta-stats', META_STATS_KEY, raw, decodeStoredMetaStats);
};

export const readLookup = async (
  context: WatchtowerStoreContext,
  lookupKey: string,
): Promise<StoredLookupDoc | null> => {
  await ensureWatchtowerStoreOpen(context);
  const storageKey = lookupKeyFor(lookupKey);
  const raw = await context.db.get(storageKey);
  if (raw === undefined) return null;
  return decodeWatchtowerStoredValue('lookup', storageKey, raw, value =>
    decodeStoredLookupDoc(value, normalizeLookupKey(lookupKey)),
  );
};

export const writeLookup = async (context: WatchtowerStoreContext, doc: StoredLookupDoc): Promise<void> => {
  await ensureWatchtowerStoreOpen(context);
  const storageKey = lookupKeyFor(doc.lookupKey);
  const serialized = serializeTaggedJson(doc);
  // The stored reader is the boundary. A record it refuses was once written
  // from a self-signed request, and every later sweep threw on it before
  // sending any counter-dispute.
  decodeStoredLookupDoc(serialized, doc.lookupKey);
  await putWithinWatchtowerQuota(context, storageKey, serialized);
};

/**
 * A lookup document lives until every retained receipt's promised expiry.
 * Changing the current TTL cannot shorten that promise. Kept forever, abandoned
 * or junk documents held the global key and byte quota and every sweep slot.
 * Serialized with appointment writes so a concurrent refresh is never deleted.
 */
export const deleteExpiredLookups = async (context: WatchtowerStoreContext, now: number): Promise<number> =>
  runSerializedAppointmentWrite(context, async () => {
    await ensureWatchtowerStoreOpen(context);
    const expired: string[] = [];
    for await (const [key, raw] of context.db.iterator({ gte: 'lookup:', lte: 'lookup:\xff' })) {
      const doc = decodeWatchtowerStoredValue('lookup', String(key), String(raw), decodeStoredLookupDoc);
      if (doc.receipts.every(receipt => (receipt.expiresAt ?? 0) < now)) expired.push(String(key));
    }
    if (expired.length === 0) return 0;
    await context.db.batch(expired.map(key => ({ type: 'del' as const, key })));
    // The next write rescans usage from disk, freeing the deleted slots.
    context.lookupUsage = null;
    invalidateWatchtowerStats(context);
    return expired.length;
  });
