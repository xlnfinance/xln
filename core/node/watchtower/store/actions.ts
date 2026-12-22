import { randomUUID } from 'node:crypto';
import { serializeTaggedJson } from '../../../protocol/serialization';
import {
  BOARD_EXPIRY_PREFIX,
  deleteExpiredLookups,
  ensureWatchtowerStoreOpen,
  invalidateWatchtowerStats,
  META_STATS_KEY,
  normalizeLookupKey,
  putWithinWatchtowerQuota,
  readMetaStats,
  REVEAL_PORT_PREFIX,
  runSerializedAppointmentWrite,
  STATS_CACHE_TTL_MS,
} from './db';
import {
  decodeStoredActionReceipt,
  decodeStoredBoardExpiryStartRecord,
  decodeStoredLookupDoc,
  decodeWatchtowerStoredValue,
} from './decode';
import { expiredRevealPortKeys } from './reveal-ports';
import type {
  StoredBoardExpiryStartRecord,
  StoredTowerActionReceipt,
  StoredTowerMetaStats,
  WatchtowerStoreContext,
  WatchtowerStoreStats,
} from './types';

const boardExpiryKey = (lookupKey: string): string => `${BOARD_EXPIRY_PREFIX}${normalizeLookupKey(lookupKey)}`;

const complaintKey = (context: WatchtowerStoreContext): string => `complaint:${context.now()}:${randomUUID()}`;

const actionReceiptPrefix = (lookupKey: string): string => `action:${normalizeLookupKey(lookupKey)}:`;

const actionReceiptKey = (context: WatchtowerStoreContext, lookupKey: string): string =>
  `${actionReceiptPrefix(lookupKey)}${context.now()}:${randomUUID()}`;

export const appendComplaint = async (
  context: WatchtowerStoreContext,
  payload: Record<string, unknown>,
): Promise<void> => {
  await ensureWatchtowerStoreOpen(context);
  await context.db.put(complaintKey(context), serializeTaggedJson({ ts: context.now(), ...payload }));
  invalidateWatchtowerStats(context);
};

const readLatestActionReceipt = async (
  context: WatchtowerStoreContext,
  lookupKey: string,
): Promise<StoredTowerActionReceipt | null> => {
  const prefix = actionReceiptPrefix(lookupKey);
  for await (const [key, raw] of context.db.iterator({ gte: prefix, lte: `${prefix}\xff`, reverse: true, limit: 1 })) {
    return decodeWatchtowerStoredValue('action-receipt', String(key), String(raw), decodeStoredActionReceipt);
  }
  return null;
};

export const appendActionReceipt = async (
  context: WatchtowerStoreContext,
  receipt: StoredTowerActionReceipt,
): Promise<void> => {
  await ensureWatchtowerStoreOpen(context);
  // A sweep runs every 30 s and appended a fresh 'skipped' receipt per
  // appointment each time, kept 365 days (about 525 MB per appointment per
  // year). Only a change of state is recorded.
  if (receipt.status === 'skipped') {
    const latest = await readLatestActionReceipt(context, receipt.lookupKey);
    if (latest?.status === 'skipped' && latest.appointmentSequence === receipt.appointmentSequence) return;
  }
  // Replace a pending tx in place, including a mined transaction that reverted.
  // A separate error row would leave its pending receipt eligible for every sweep.
  const minedError = receipt.status === 'error' && Number(receipt.blockNumber) > 0;
  if (receipt.txHash && (receipt.status === 'pending' || receipt.status === 'submitted' || minedError)) {
    const prefix = actionReceiptPrefix(receipt.lookupKey);
    const targetHash = receipt.txHash.toLowerCase();
    for await (const [key, raw] of context.db.iterator({ gte: prefix, lte: `${prefix}\xff`, reverse: true })) {
      const existing = decodeWatchtowerStoredValue('action-receipt', String(key), String(raw), decodeStoredActionReceipt);
      if (existing.txHash?.toLowerCase() === targetHash) {
        if (existing.status !== 'pending' && existing.blockNumber) return;
        await context.db.put(String(key), serializeTaggedJson(receipt));
        invalidateWatchtowerStats(context);
        return;
      }
    }
  }
  const metaStats = await readMetaStats(context);
  await context.db.batch([
    {
      type: 'put',
      key: actionReceiptKey(context, receipt.lookupKey),
      value: serializeTaggedJson(receipt),
    },
    {
      type: 'put',
      key: META_STATS_KEY,
      value: serializeTaggedJson({
        actionReceiptCount: metaStats.actionReceiptCount + 1,
      } satisfies StoredTowerMetaStats),
    },
  ]);
  invalidateWatchtowerStats(context);
};

export const listActionReceipts = async (
  context: WatchtowerStoreContext,
  lookupKey: string,
): Promise<StoredTowerActionReceipt[]> => {
  await ensureWatchtowerStoreOpen(context);
  const prefix = actionReceiptPrefix(lookupKey);
  const receipts: StoredTowerActionReceipt[] = [];
  for await (const [key, raw] of context.db.iterator({
    gte: prefix,
    lte: `${prefix}\xff`,
    reverse: true,
  })) {
    receipts.push(
      decodeWatchtowerStoredValue('action-receipt', String(key), String(raw), decodeStoredActionReceipt),
    );
  }
  return receipts;
};

export const upsertBoardExpiryStart = async (
  context: WatchtowerStoreContext,
  record: StoredBoardExpiryStartRecord,
): Promise<StoredBoardExpiryStartRecord> =>
  runSerializedAppointmentWrite(context, async () => {
    await ensureWatchtowerStoreOpen(context);
    const normalizedKey = normalizeLookupKey(record.lookupKey);
    const normalizedRuntimeId = record.runtimeId.trim().toLowerCase();
    const dbKey = boardExpiryKey(normalizedKey);
    try {
      const rawExisting = await context.db.get(dbKey);
      if (rawExisting) {
        const existing = decodeWatchtowerStoredValue(
          'board-expiry',
          dbKey,
          rawExisting,
          value => decodeStoredBoardExpiryStartRecord(value, normalizedKey),
        );
        if (existing.runtimeId !== normalizedRuntimeId) {
          throw new Error(`TOWER_BOARD_EXPIRY_RUNTIME_ID_MISMATCH:${existing.runtimeId}:${normalizedRuntimeId}`);
        }
        if (
          record.appointmentSequence < existing.appointmentSequence
          || (
            record.appointmentSequence === existing.appointmentSequence
            && record.ownerSignedAt < existing.ownerSignedAt
          )
        ) {
          throw new Error(
            `TOWER_BOARD_EXPIRY_STALE:${record.appointmentSequence}:${existing.appointmentSequence}`,
          );
        }
      }
    } catch (error) {
      const isNotFound = (error as { code?: string })?.code === 'LEVEL_NOT_FOUND';
      if (!isNotFound) throw error;
    }
    const stored: StoredBoardExpiryStartRecord = {
      ...record,
      lookupKey: normalizedKey,
      runtimeId: normalizedRuntimeId,
      depositoryAddress: record.depositoryAddress.trim().toLowerCase(),
      watchedEntityId: record.watchedEntityId.trim().toLowerCase(),
      counterentity: record.counterentity.trim().toLowerCase(),
      ...(record.retiredEntityId ? { retiredEntityId: record.retiredEntityId.trim().toLowerCase() } : {}),
      retiredBoardHash: record.retiredBoardHash.trim().toLowerCase(),
      updatedAt: context.now(),
    };
    await putWithinWatchtowerQuota(context, dbKey, serializeTaggedJson(stored));
    return stored;
  });

export const listBoardExpiryStarts = async (
  context: WatchtowerStoreContext,
  lookupKey?: string,
): Promise<StoredBoardExpiryStartRecord[]> => {
  await ensureWatchtowerStoreOpen(context);
  if (lookupKey !== undefined) {
    const normalizedKey = normalizeLookupKey(lookupKey);
    const dbKey = boardExpiryKey(normalizedKey);
    try {
      const raw = await context.db.get(dbKey);
      return raw
        ? [decodeWatchtowerStoredValue('board-expiry', dbKey, raw, value => decodeStoredBoardExpiryStartRecord(value, normalizedKey))]
        : [];
    } catch (error) {
      if ((error as { code?: string })?.code === 'LEVEL_NOT_FOUND') return [];
      throw error;
    }
  }
  const records: StoredBoardExpiryStartRecord[] = [];
  for await (const [key, raw] of context.db.iterator({
    gte: BOARD_EXPIRY_PREFIX,
    lte: `${BOARD_EXPIRY_PREFIX}\xff`,
  })) {
    records.push(
      decodeWatchtowerStoredValue('board-expiry', String(key), String(raw), decodeStoredBoardExpiryStartRecord),
    );
  }
  return records;
};

export const getStats = async (context: WatchtowerStoreContext): Promise<WatchtowerStoreStats> => {
  await ensureWatchtowerStoreOpen(context);
  const currentTime = context.now();
  if (context.cachedStats && currentTime - context.cachedStats.cachedAt < STATS_CACHE_TTL_MS) {
    return context.cachedStats.value;
  }
  let lookupCount = 0;
  let lastResortAppointmentCount = 0;
  for await (const [key, raw] of context.db.iterator({ gte: 'lookup:', lte: 'lookup:\xff' })) {
    lookupCount += 1;
    const doc = decodeWatchtowerStoredValue('lookup', String(key), String(raw), decodeStoredLookupDoc);
    if (doc.bundles.some(entry => entry.towerMode === 'delayed_last_resort' && !!entry.lastResortPayload)) {
      lastResortAppointmentCount += 1;
    }
  }
  const metaStats = await readMetaStats(context);
  const value = {
    lookupCount,
    lastResortAppointmentCount,
    actionReceiptCount: metaStats.actionReceiptCount,
  };
  context.cachedStats = { cachedAt: currentTime, value };
  return value;
};

const collectExpiredKeys = async (context: WatchtowerStoreContext, cutoff: number): Promise<string[]> => {
  const keys: string[] = [];
  for await (const [key, raw] of context.db.iterator()) {
    if (key.startsWith(BOARD_EXPIRY_PREFIX)) {
      const record = decodeWatchtowerStoredValue('board-expiry', String(key), String(raw), decodeStoredBoardExpiryStartRecord);
      if (record.updatedAt < cutoff) keys.push(key);
      continue;
    }
    const parts = String(key).split(':');
    const timestamp = key.startsWith('action:')
      ? Number(parts[2] || 0)
      : key.startsWith('complaint:')
        ? Number(parts[1] || 0)
        : 0;
    if (Number.isFinite(timestamp) && timestamp > 0 && timestamp < cutoff) {
      keys.push(key);
    }
  }
  return keys;
};

export const pruneExpired = async (context: WatchtowerStoreContext): Promise<{ deleted: number }> => {
  await ensureWatchtowerStoreOpen(context);
  const now = context.now();
  const cutoff = now - context.receiptTtlMs;
  const deletedLookups = await deleteExpiredLookups(context, now);
  return runSerializedAppointmentWrite(context, async () => {
    const keysToDelete = [
      ...await collectExpiredKeys(context, cutoff),
      ...await expiredRevealPortKeys(context, Math.floor(now / 1_000)),
    ];
    if (keysToDelete.length === 0) return { deleted: deletedLookups };
    const metaStats = await readMetaStats(context);
    const deletedActionReceipts = keysToDelete.filter(key => key.startsWith('action:')).length;
    const deletedCountedRecord = keysToDelete.some(key =>
      key.startsWith(BOARD_EXPIRY_PREFIX) || key.startsWith(REVEAL_PORT_PREFIX));
    await context.db.batch([
      ...keysToDelete.map(key => ({ type: 'del' as const, key })),
      {
        type: 'put' as const,
        key: META_STATS_KEY,
        value: serializeTaggedJson({
          actionReceiptCount: Math.max(0, metaStats.actionReceiptCount - deletedActionReceipts),
        } satisfies StoredTowerMetaStats),
      },
    ]);
    if (deletedCountedRecord) context.lookupUsage = null;
    const ports = await context.revealPorts;
    for (const key of keysToDelete) ports?.delete(key);
    invalidateWatchtowerStats(context);
    return { deleted: deletedLookups + keysToDelete.length };
  });
};
