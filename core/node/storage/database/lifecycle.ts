import { encodeBuffer, writeBatch } from '../codec/codec';
import {
  copyKeyRange, copyKeys, deleteKeyRange, deleteKeys, firstKey, iterateKeys, readRawOrNull, readValidatedOrNull,
} from './level';
import { readSnapshotManifest } from './snapshot-manifest';
import {
  BOUNDED_STORAGE_DELETE_BATCH_SIZE,
  deleteBoundedStorageValues,
  listBoundedValueChunkKeysForRow,
} from '../codec/bounded-value';
import {
  AUXILIARY_NODE_TAGS,
  LIVE_STATE_TAGS,
  KEY_ENTITY_CONTEXT_PAYLOAD,
  KEY_FRAME,
  KEY_HEAD,
  KEY_LIVE_ACCOUNT,
  KEY_LIVE_ENTITY,
  KEY_LIVE_REPLICA_META,
  KEY_RUNTIME_OUTPUT_BODY,
  KEY_RUNTIME_OUTPUT_INDEX,
  KEY_SNAPSHOT_ACCOUNT,
  KEY_SNAPSHOT_BOOK,
  KEY_SNAPSHOT_ENTITY,
  KEY_SNAPSHOT_REPLICA_META,
  KEY_SNAPSHOT_MANIFEST,
  KEY_SNAPSHOT_GRAPH,
  assertStorageSchemaVersion,
  decodeHeight,
  encodeHeight,
  keyFrame,
  keySnapshotAccountPrefix,
  keySnapshotBookPrefix,
  keySnapshotEntityPrefix,
  keySnapshotManifest,
  keySnapshotGraph,
  keySnapshotGraphPrefix,
  keySnapshotReplicaMetaPrefix,
  parseLiveBookKey,
  parseSnapshotAccountKey,
  parseSnapshotEntityKey,
  parseSnapshotManifestHeight,
  snapshotKeyForLiveKey,
} from '../keys';
import { readSnapshotBookGraph } from '../read/book-graph';
import { readAccountStorageLayout } from '../schema/account-layout';
import { readEntityStorageLayout } from '../schema/entity/layout';
import { createSnapshotAccountGraphView, createSnapshotEntityGraphView } from './snapshot-graph-view';
import { iterateRuntimeMachineGraphPhysicalKeys } from '../wal/runtime-machine-graph';
import {
  anchorRuntimeOutputIndexes,
  prepareAnchoredRuntimeOutputEpochRows,
} from '../wal/outbox-payload';
import { readRawMany, type KeyRangeOptions } from './level';
import type {
  RuntimeDbLike,
  StorageDoc,
  StorageEpochSeedStats,
  StorageHead,
  StoragePersistenceBoundaryHook,
  StorageSnapshotManifest,
} from '../types';
import {
  assertStorageAccountDocBinding,
  assertStorageEntityDocBinding,
  validateStorageHeadValue,
} from '../schema/authoritative-schema';

export const readSnapshotDocs = async (
  db: RuntimeDbLike,
  height: number,
): Promise<StorageDoc[]> => {
  const docs: StorageDoc[] = [];
  for await (const key of iterateKeys(db, { prefix: keySnapshotEntityPrefix(height) })) {
    const { height: keyHeight, entityId } = parseSnapshotEntityKey(key);
    if (keyHeight !== height) throw new Error(`STORAGE_SNAPSHOT_ENTITY_HEIGHT_MISMATCH:${keyHeight}:${height}`);
    const stored = await readEntityStorageLayout(
      createSnapshotEntityGraphView(db, height),
      entityId,
      Buffer.concat([Buffer.from([KEY_LIVE_ENTITY]), key.subarray(9)]),
    );
    if (!stored) throw new Error(`STORAGE_SNAPSHOT_ENTITY_GRAPH_MISSING:${height}:${entityId}`);
    docs.push({
      family: 'entity',
      entityId,
      value: assertStorageEntityDocBinding(
        stored.doc,
        entityId,
        `snapshot:${height}`,
      ),
    });
  }
  for await (const key of iterateKeys(db, { prefix: keySnapshotAccountPrefix(height) })) {
    const { height: keyHeight, entityId, counterpartyId } = parseSnapshotAccountKey(key);
    if (keyHeight !== height) throw new Error(`STORAGE_SNAPSHOT_ACCOUNT_HEIGHT_MISMATCH:${keyHeight}:${height}`);
    const stored = await readAccountStorageLayout(
      createSnapshotAccountGraphView(db, height),
      entityId,
      counterpartyId,
      Buffer.concat([Buffer.from([KEY_LIVE_ACCOUNT]), key.subarray(9)]),
    );
    if (!stored) throw new Error(`STORAGE_SNAPSHOT_ACCOUNT_GRAPH_MISSING:${height}:${entityId}:${counterpartyId}`);
    docs.push({
      family: 'account',
      entityId,
      counterpartyId,
      value: assertStorageAccountDocBinding(
        stored.doc,
        entityId,
        counterpartyId,
        `snapshot:${height}`,
      ),
    });
  }
  for await (const key of iterateKeys(db, { prefix: keySnapshotBookPrefix(height) })) {
    const { entityId, pairId } = parseLiveBookKey(key, 9);
    const value = await readSnapshotBookGraph(db, height, entityId, pairId);
    if (!value) throw new Error(`STORAGE_SNAPSHOT_BOOK_GRAPH_MISSING:${height}:${entityId}:${pairId}`);
    docs.push({
      family: 'book',
      entityId,
      pairId,
      value,
    });
  }
  return docs;
};

const copyKeysWithChunks = async (
  sourceDb: RuntimeDbLike,
  targetDb: RuntimeDbLike,
  keys: AsyncIterable<Buffer> | readonly Buffer[],
): Promise<{ bytes: number; count: number }> => {
  let bytes = 0;
  let count = 0;
  let pending: Buffer[] = [];
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const ownerKeys = pending;
    pending = [];
    const ownerValues = await readRawMany(sourceDb, ownerKeys);
    const batch = targetDb.batch();
    const chunkKeys: Buffer[] = [];
    for (let i = 0; i < ownerKeys.length; i += 1) {
      const key = ownerKeys[i];
      const value = ownerValues[i];
      if (!key || !value) throw new Error(`STORAGE_EPOCH_SEED_ROW_MISSING:${key?.toString('hex') ?? 'unknown'}`);
      batch.put(key, value);
      bytes += key.byteLength + value.byteLength;
      count += 1;
      for (const chunkKey of listBoundedValueChunkKeysForRow(key, value)) {
        chunkKeys.push(chunkKey);
      }
    }
    if (chunkKeys.length > 0) {
      const chunkValues = await readRawMany(sourceDb, chunkKeys);
      for (let i = 0; i < chunkKeys.length; i += 1) {
        const chunkKey = chunkKeys[i];
        const chunkValue = chunkValues[i];
        if (!chunkKey || !chunkValue) {
          throw new Error(`STORAGE_EPOCH_SEED_CHUNK_MISSING:${chunkKey?.toString('hex') ?? 'unknown'}`);
        }
        batch.put(chunkKey, chunkValue);
        bytes += chunkKey.byteLength + chunkValue.byteLength;
        count += 1;
      }
    }
    await writeBatch(batch, { sync: false });
  };
  for await (const key of keys) {
    pending.push(key);
    if (pending.length >= 256) await flush();
  }
  await flush();
  return { bytes, count };
};

const copyRangeWithChunks = (
  sourceDb: RuntimeDbLike,
  targetDb: RuntimeDbLike,
  range: KeyRangeOptions,
): Promise<{ bytes: number; count: number }> =>
  copyKeysWithChunks(sourceDb, targetDb, iterateKeys(sourceDb, range));

export type WalEpochSeedResult = StorageEpochSeedStats & Readonly<{
  epochStartHeight: number;
  head: StorageHead;
}>;

/**
 * Seeds a brand-new authoritative WAL epoch database from `sourceWalDb` at
 * materialized `snapshotHeight` WITHOUT mutating `sourceWalDb`, so the closed
 * prior epoch can be archived verbatim for cold/HDD retention and independent
 * verification.
 */
export const seedFreshWalEpoch = async (options: {
  sourceWalDb: RuntimeDbLike;
  targetWalDb: RuntimeDbLike;
  snapshotHeight: number;
  onProgress?: (stage: string) => void;
}): Promise<WalEpochSeedResult> => {
  const { sourceWalDb, targetWalDb, snapshotHeight, onProgress } = options;
  const head = await readValidatedOrNull(sourceWalDb, KEY_HEAD, validateStorageHeadValue);
  if (!head) throw new Error('STORAGE_WAL_EPOCH_SEED_HEAD_MISSING');
  assertStorageSchemaVersion(head.schemaVersion, 'wal-epoch-source-head');
  if (head.latestHeight > 0 && snapshotHeight !== head.latestHeight) {
    throw new Error(
      `STORAGE_EPOCH_SEED_REQUIRES_LATEST_SNAPSHOT: snapshot=${snapshotHeight} latest=${head.latestHeight}`,
    );
  }
  const firstFrameKey = await firstKey(sourceWalDb, { prefix: Buffer.from([KEY_FRAME]) });
  const epochStartHeight = firstFrameKey ? decodeHeight(firstFrameKey) : snapshotHeight;

  let liveBytes = 0;
  let snapshotBytes = 0;
  let frameBytes = 0;
  let docCount = 0;

  const onCopyBatch = onProgress ? (): void => onProgress('wal-copy-heartbeat') : undefined;
  // Live graph, auxiliary nodes, and replica meta store any continuation rows
  // inline inside their own prefixes rather than under top-level 0x11 chunks.
  for (const tag of [...LIVE_STATE_TAGS, ...AUXILIARY_NODE_TAGS, KEY_LIVE_REPLICA_META]) {
    const copied = await copyKeyRange(
      sourceWalDb,
      targetWalDb,
      { prefix: Buffer.from([tag]) },
      key => key,
      onCopyBatch,
      { sync: false },
    );
    liveBytes += copied.bytes;
    docCount += copied.count;
  }
  const machineCopied = await copyKeys(
    sourceWalDb,
    targetWalDb,
    iterateRuntimeMachineGraphPhysicalKeys(sourceWalDb),
    key => key,
    onCopyBatch,
    { sync: false },
  );
  liveBytes += machineCopied.bytes;
  docCount += machineCopied.count;
  onProgress?.('wal-live');

  const manifestKey = keySnapshotManifest(snapshotHeight);
  const manifestRaw = await readRawOrNull(sourceWalDb, manifestKey);
  if (!manifestRaw) {
    throw new Error(`STORAGE_WAL_EPOCH_SEED_MANIFEST_MISSING: height=${snapshotHeight}`);
  }
  const manifestBatch = targetWalDb.batch();
  manifestBatch.put(manifestKey, manifestRaw);
  await writeBatch(manifestBatch, { sync: false });
  snapshotBytes += manifestKey.byteLength + manifestRaw.byteLength;
  docCount += 1;

  // Snapshot continuations (including chunked runtimeMachine leaves) are stored
  // verbatim under keySnapshotGraphPrefix as 0x35 || height || 0x11 || ..., so
  // snapshot prefixes must be copied verbatim without top-level 0x11 lookups.
  for (const prefix of [
    keySnapshotEntityPrefix(snapshotHeight),
    keySnapshotAccountPrefix(snapshotHeight),
    keySnapshotBookPrefix(snapshotHeight),
    keySnapshotReplicaMetaPrefix(snapshotHeight),
    keySnapshotGraphPrefix(snapshotHeight),
  ]) {
    const copied = await copyKeyRange(
      sourceWalDb,
      targetWalDb,
      { prefix },
      key => key,
      onCopyBatch,
      { sync: false },
    );
    snapshotBytes += copied.bytes;
    docCount += copied.count;
  }
  onProgress?.('wal-snapshot');

  const anchorFrameKey = keyFrame(snapshotHeight);
  const anchorFrameRaw = await readRawOrNull(sourceWalDb, anchorFrameKey);
  if (!anchorFrameRaw) {
    throw new Error(`STORAGE_WAL_EPOCH_SEED_FRAME_MISSING: height=${snapshotHeight}`);
  }
  const frameCopied = await copyKeysWithChunks(sourceWalDb, targetWalDb, [anchorFrameKey]);
  frameBytes += frameCopied.bytes;
  docCount += frameCopied.count;

  const ctxCopied = await copyRangeWithChunks(sourceWalDb, targetWalDb, {
    gte: Buffer.concat([Buffer.from([KEY_ENTITY_CONTEXT_PAYLOAD]), encodeHeight(snapshotHeight)]),
    lt: Buffer.concat([Buffer.from([KEY_ENTITY_CONTEXT_PAYLOAD]), encodeHeight(snapshotHeight + 1)]),
  });
  frameBytes += ctxCopied.bytes;
  docCount += ctxCopied.count;

  const outboxAnchor = await prepareAnchoredRuntimeOutputEpochRows(sourceWalDb, snapshotHeight);
  if (outboxAnchor.indexRows.length > 0) {
    const idxBatch = targetWalDb.batch();
    for (const row of outboxAnchor.indexRows) {
      idxBatch.put(row.key, row.value);
      frameBytes += row.key.byteLength + row.value.byteLength;
      docCount += 1;
    }
    await writeBatch(idxBatch, { sync: false });
  }
  if (outboxAnchor.bodyOwnerKeys.length > 0) {
    const uniqueBodyKeys = Array.from(
      new Map(outboxAnchor.bodyOwnerKeys.map(key => [key.toString('hex'), key])).values(),
    );
    const bodyCopied = await copyKeysWithChunks(sourceWalDb, targetWalDb, uniqueBodyKeys);
    frameBytes += bodyCopied.bytes;
    docCount += bodyCopied.count;
  }
  onProgress?.('wal-frame');

  const seededWalBytes = liveBytes + snapshotBytes + frameBytes;
  const seededHead: StorageHead = {
    ...head,
    latestHeight: snapshotHeight,
    latestMaterializedHeight: snapshotHeight,
    latestSnapshotHeight: snapshotHeight,
    epochReplayBytes: 0,
    retainedWalBytes: seededWalBytes,
  };
  const headBatch = targetWalDb.batch();
  headBatch.put(KEY_HEAD, encodeBuffer(seededHead));
  await writeBatch(headBatch, { sync: true });

  return { epochStartHeight, head: seededHead, liveBytes, snapshotBytes, frameBytes, docCount };
};

export const seedFreshStorageEpoch = async (options: {
  sourceDb: RuntimeDbLike;
  targetDb: RuntimeDbLike;
  snapshotHeight: number;
  retainedWalBytes?: number;
  onProgress?: (stage: string) => void;
}): Promise<StorageEpochSeedStats> => {
  const head = await readValidatedOrNull(options.sourceDb, KEY_HEAD, validateStorageHeadValue);
  if (!head) return { liveBytes: 0, snapshotBytes: 0, frameBytes: 0, docCount: 0 };
  assertStorageSchemaVersion(head.schemaVersion, 'epoch-source-head');
  const latestHeight = head.latestHeight;
  if (latestHeight > 0 && options.snapshotHeight !== latestHeight) {
    throw new Error(
      `STORAGE_EPOCH_SEED_REQUIRES_LATEST_SNAPSHOT: snapshot=${options.snapshotHeight} latest=${latestHeight}`,
    );
  }

  let liveBytes = 0;
  let docCount = 0;

  const onCurrentCopyBatch = options.onProgress ? (): void => options.onProgress?.('current-copy-heartbeat') : undefined;
  for (const tag of [...LIVE_STATE_TAGS, ...AUXILIARY_NODE_TAGS]) {
    const copied = await copyKeyRange(
      options.sourceDb,
      options.targetDb,
      { prefix: Buffer.from([tag]) },
      key => key,
      onCurrentCopyBatch,
      { sync: false },
    );
    liveBytes += copied.bytes;
    docCount += copied.count;
  }

  options.onProgress?.('current-seed');
  const batch = options.targetDb.batch();
  batch.put(
    KEY_HEAD,
    encodeBuffer({
      ...head,
      latestMaterializedHeight: options.snapshotHeight,
      latestSnapshotHeight: options.snapshotHeight,
      epochReplayBytes: 0,
      retainedWalBytes: options.retainedWalBytes ?? head.retainedWalBytes,
    } satisfies StorageHead),
  );
  await writeBatch(batch, { sync: true });

  return { liveBytes, snapshotBytes: 0, frameBytes: 0, docCount };
};

export const listSnapshotHeights = async (db: RuntimeDbLike): Promise<number[]> => {
  const heights: number[] = [];
  for await (const key of iterateKeys(db, { prefix: Buffer.from([KEY_SNAPSHOT_MANIFEST]) })) {
    heights.push(parseSnapshotManifestHeight(key));
  }
  return heights.sort((left, right) => left - right);
};

const SNAPSHOT_BODY_FAMILIES = [
  { label: 'entity', tag: KEY_SNAPSHOT_ENTITY, hasExactLength: (key: Buffer) => key.byteLength === 41 },
  { label: 'account', tag: KEY_SNAPSHOT_ACCOUNT, hasExactLength: (key: Buffer) => key.byteLength === 73 },
  { label: 'replica-meta', tag: KEY_SNAPSHOT_REPLICA_META, hasExactLength: (key: Buffer) => key.byteLength === 73 },
  {
    label: 'book',
    tag: KEY_SNAPSHOT_BOOK,
    hasExactLength: (key: Buffer) => key.byteLength >= 43 && key.byteLength === 43 + key.readUInt16BE(41),
  },
  { label: 'graph', tag: KEY_SNAPSHOT_GRAPH, hasExactLength: (key: Buffer) => key.byteLength > 10 },
] as const;

const snapshotBodyHeight = (family: typeof SNAPSHOT_BODY_FAMILIES[number], key: Buffer): number => {
  if (!family.hasExactLength(key)) {
    throw new Error(`STORAGE_SNAPSHOT_BODY_KEY_INVALID: family=${family.label} bytes=${key.byteLength}`);
  }
  const height = decodeHeight(key);
  if (height <= 0) throw new Error(`STORAGE_SNAPSHOT_BODY_HEIGHT_INVALID: family=${family.label} height=${height}`);
  return height;
};

/**
 * Snapshots are kept for good and this runs inside a frame commit. The rows of
 * one height are adjacent, so one seek per height finds them all: the cost
 * follows the number of snapshots, never the rows in them.
 */
const readSnapshotBodyHeights = async (db: RuntimeDbLike): Promise<Set<number>> => {
  const heights = new Set<number>();
  for (const family of SNAPSHOT_BODY_FAMILIES) {
    const lt = Buffer.from([family.tag + 1]);
    let gte = Buffer.from([family.tag]);
    for (let key = await firstKey(db, { gte, lt }); key; key = await firstKey(db, { gte, lt })) {
      const height = snapshotBodyHeight(family, key);
      heights.add(height);
      gte = Buffer.concat([Buffer.from([family.tag]), encodeHeight(height + 1)]);
    }
  }
  return heights;
};

/** The offline inspection reads every body key, which a frame commit must not. */
export const assertSnapshotBodyKeys = async (db: RuntimeDbLike): Promise<void> => {
  for (const family of SNAPSHOT_BODY_FAMILIES) {
    for await (const key of iterateKeys(db, { prefix: Buffer.from([family.tag]) })) snapshotBodyHeight(family, key);
  }
};

const pruneUnpublishedSnapshots = async (
  db: RuntimeDbLike,
  onPersistenceBoundary?: StoragePersistenceBoundaryHook,
): Promise<number> => {
  const head = await readValidatedOrNull(db, KEY_HEAD, validateStorageHeadValue);
  if (!head) throw new Error('STORAGE_SNAPSHOT_CLEANUP_HEAD_MISSING');
  assertStorageSchemaVersion(head.schemaVersion, 'snapshot-cleanup-head');
  const { latestHeight, latestSnapshotHeight: publishedHeight } = head;
  const manifestHeights = await listSnapshotHeights(db);
  const manifestSet = new Set(manifestHeights);
  for (const height of manifestHeights) {
    if (height > latestHeight) {
      throw new Error(`STORAGE_SNAPSHOT_MANIFEST_AFTER_HEAD: snapshot=${height} latest=${latestHeight}`);
    }
    if (!await readSnapshotManifest(db, height)) {
      throw new Error(`STORAGE_VERIFY_SNAPSHOT_MANIFEST_MISSING: height=${height}`);
    }
  }
  if (publishedHeight > 0 && !manifestSet.has(publishedHeight)) {
    throw new Error(`STORAGE_VERIFY_SNAPSHOT_MANIFEST_MISSING: height=${publishedHeight}`);
  }

  const bodyHeights = await readSnapshotBodyHeights(db);
  for (const height of bodyHeights) {
    if (height > latestHeight) {
      throw new Error(`STORAGE_SNAPSHOT_BODY_AFTER_HEAD: snapshot=${height} latest=${latestHeight}`);
    }
  }
  const staleHeights = new Set(
    manifestHeights.filter((height) => height > publishedHeight),
  );
  for (const height of bodyHeights) {
    if (!manifestSet.has(height)) staleHeights.add(height);
  }
  staleHeights.delete(publishedHeight);

  let removedBytes = 0;
  for (const height of [...staleHeights].sort((left, right) => left - right)) {
    removedBytes += await pruneSnapshot(db, height, onPersistenceBoundary);
  }
  return removedBytes;
};

export const createSnapshot = async (
  sourceDb: RuntimeDbLike,
  targetDb: RuntimeDbLike,
  height: number,
  createdAt = 0,
  onPersistenceBoundary?: StoragePersistenceBoundaryHook,
): Promise<{ docCount: number; bytes: number }> => {
  await pruneUnpublishedSnapshots(targetDb, onPersistenceBoundary);
  const onBatch = async (): Promise<void> => onPersistenceBoundary?.('after-snapshot-body-batch');
  let written = 0;
  let bytes = 0;
  // Write snapshot body chunks without per-chunk fsync (02 P1-5).
  // Crash safety: pruneUnpublishedSnapshots deletes any snapshot lacking its
  // manifest on reopen; the final manifest batch below carries the fsync fence.
  const bodyWriteOptions = { sync: false } as const;
  for (const tag of [...LIVE_STATE_TAGS, ...AUXILIARY_NODE_TAGS]) {
    const copied = await copyKeyRange(
      sourceDb,
      targetDb,
      { prefix: Buffer.from([tag]) },
      key => snapshotKeyForLiveKey(height, key),
      onBatch,
      bodyWriteOptions,
    );
    written += copied.count;
    bytes += copied.bytes;
  }
  // Branch/leaf rows and the continuations of chunked rows are copied
  // verbatim under the same live keys, so pruneSnapshot's height prefix owns
  // every one of them.
  const runtimeMachine = await copyKeys(
    sourceDb,
    targetDb,
    iterateRuntimeMachineGraphPhysicalKeys(sourceDb),
    key => keySnapshotGraph(height, key),
    onBatch,
    bodyWriteOptions,
  );
  written += runtimeMachine.count;
  bytes += runtimeMachine.bytes;
  const replicaMetas = await copyKeyRange(
    sourceDb,
    targetDb,
    { prefix: Buffer.from([KEY_LIVE_REPLICA_META]) },
    key => snapshotKeyForLiveKey(height, key),
    onBatch,
    bodyWriteOptions,
  );
  written += replicaMetas.count;
  bytes += replicaMetas.bytes;
  const batch = targetDb.batch();
  const manifestKey = keySnapshotManifest(height);
  const manifestValue = encodeBuffer({ height, createdAt: Math.max(0, Math.floor(Number(createdAt || 0))), docCount: written } satisfies StorageSnapshotManifest);
  batch.put(manifestKey, manifestValue);
  await writeBatch(batch);
  await onPersistenceBoundary?.('after-snapshot-manifest');
  bytes += manifestKey.byteLength + manifestValue.byteLength;
  return { docCount: written, bytes };
};

const pruneSnapshot = async (
  db: RuntimeDbLike,
  height: number,
  onPersistenceBoundary?: StoragePersistenceBoundaryHook,
): Promise<number> => {
  const prefixes = [
    keySnapshotEntityPrefix(height),
    keySnapshotAccountPrefix(height),
    keySnapshotBookPrefix(height),
    keySnapshotGraphPrefix(height),
    keySnapshotReplicaMetaPrefix(height),
  ];
  let removedBytes = 0;
  // Delete the manifest first. If a crash happens mid-prune, leftover docs are
  // harmless orphans; the opposite order can leave a manifest pointing at
  // missing snapshot docs.
  const onPruneBatch = async (): Promise<void> => {
    await onPersistenceBoundary?.('after-snapshot-retention-prune');
  };
  removedBytes += await deleteKeys(db, [keySnapshotManifest(height)], onPruneBatch);
  for (const prefix of prefixes) {
    removedBytes += (await deleteKeyRange(db, { prefix }, () => true, onPruneBatch)).removedBytes;
  }
  return removedBytes;
};

export const maybeRotateSnapshots = async (
  db: RuntimeDbLike,
  retainSnapshots: number,
  onPersistenceBoundary?: StoragePersistenceBoundaryHook,
): Promise<number> => {
  const heights = await listSnapshotHeights(db);
  if (heights.length <= retainSnapshots) return 0;
  let removedBytes = 0;
  for (const height of heights.slice(0, Math.max(0, heights.length - retainSnapshots))) {
    removedBytes += await pruneSnapshot(db, height, onPersistenceBoundary);
  }
  return removedBytes;
};

/**
 * Height-prefixed WAL rows owned by one Runtime frame. Each owner row may be
 * a bounded manifest, so deletion goes through the bounded deleter and takes
 * its continuation rows in the same batch.
 */
const WAL_HEIGHT_OWNER_FAMILIES = [
  { tag: KEY_FRAME, height: (key: Buffer): number => decodeHeight(key) },
  { tag: KEY_RUNTIME_OUTPUT_INDEX, height: (key: Buffer): number => decodeHeight(key) },
  { tag: KEY_ENTITY_CONTEXT_PAYLOAD, height: (key: Buffer): number => decodeHeight(key) },
] as const;

export const pruneWalBeforeHeight = async (
  db: RuntimeDbLike,
  heightInclusive: number,
  onPersistenceBoundary?: StoragePersistenceBoundaryHook,
): Promise<number> => {
  const cutoff = Math.max(0, Math.floor(Number(heightInclusive)));
  if (cutoff <= 0) return 0;
  const retainedSnapshots = new Set(await listSnapshotHeights(db));
  const onPruneBatch = async (): Promise<void> => {
    await onPersistenceBoundary?.('after-replay-prune');
  };
  // The oldest retained snapshot and the first frame above the cut keep their
  // outbox: anchor both before any row below them is deleted.
  const anchored = await anchorRuntimeOutputIndexes(
    db,
    [...[...retainedSnapshots].filter(height => height <= cutoff), cutoff + 1],
  );
  let removedBytes = -anchored.addedBytes;
  let ownerKeys: Buffer[] = [];
  const flush = async (): Promise<void> => {
    if (ownerKeys.length === 0) return;
    removedBytes += (await deleteBoundedStorageValues(db, ownerKeys, onPruneBatch)).removedBytes;
    ownerKeys = [];
  };
  for (const family of WAL_HEIGHT_OWNER_FAMILIES) {
    for await (const key of iterateKeys(db, {
      gte: Buffer.from([family.tag]),
      lt: Buffer.concat([Buffer.from([family.tag]), encodeHeight(cutoff + 1)]),
    })) {
      if (retainedSnapshots.has(family.height(key))) continue;
      ownerKeys.push(key);
      if (ownerKeys.length >= BOUNDED_STORAGE_DELETE_BATCH_SIZE) await flush();
    }
    await flush();
  }
  for await (const key of iterateKeys(db, {
    gte: Buffer.from([KEY_RUNTIME_OUTPUT_BODY]),
    lt: Buffer.concat([Buffer.from([KEY_RUNTIME_OUTPUT_BODY]), encodeHeight(cutoff + 1)]),
  })) {
    if (anchored.retainedBodyKeys.has(key.toString('hex'))) continue;
    ownerKeys.push(key);
    if (ownerKeys.length >= BOUNDED_STORAGE_DELETE_BATCH_SIZE) await flush();
  }
  await flush();
  return removedBytes;
};

import { Buffer } from '../../../support/platform-crypto';
