import { encodeBuffer, writeBatch } from '../codec/codec';
import { copyKeyRange, copyKeys, deleteKeyRange, deleteKeys, iterateKeys, readValidatedOrNull } from './level';
import {
  BOUNDED_STORAGE_DELETE_BATCH_SIZE,
  deleteBoundedStorageValues,
} from '../codec/bounded-value';
import {
  KEY_ENTITY_CONTEXT_PAYLOAD,
  KEY_FRAME,
  KEY_HEAD,
  KEY_LIVE_ACCOUNT,
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_FIELD,
  KEY_LIVE_ACCOUNT_LEAF,
  KEY_LIVE_BOOK,
  KEY_LIVE_BOOK_BRANCH,
  KEY_LIVE_BOOK_LEAF,
  KEY_LIVE_ENTITY,
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_FIELD,
  KEY_LIVE_ENTITY_LEAF,
  KEY_LIVE_REPLICA_META,
  KEY_RUNTIME_OUTPUT_BODY,
  KEY_RUNTIME_OUTPUT_INDEX,
  KEY_CERTIFIED_BOARD_NODE,
  KEY_ACCOUNT_J_CLAIM_NODE,
  KEY_SNAPSHOT_ACCOUNT,
  KEY_SNAPSHOT_BOOK,
  KEY_SNAPSHOT_ENTITY,
  KEY_SNAPSHOT_REPLICA_META,
  KEY_SNAPSHOT_MANIFEST,
  KEY_SNAPSHOT_GRAPH,
  assertStorageSchemaVersion,
  decodeHeight,
  encodeHeight,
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
} from '../keys';
import { readSnapshotBookGraph } from '../read/book-graph';
import { readAccountStorageLayout } from '../schema/account-layout';
import { readEntityStorageLayout } from '../schema/entity/layout';
import { createSnapshotAccountGraphView, createSnapshotEntityGraphView } from './snapshot-graph-view';
import { iterateRuntimeMachineGraphPhysicalKeys } from '../wal/runtime-machine-graph';
import { anchorRuntimeOutputIndexes } from '../wal/outbox-payload';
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
  validateStorageAccountDocValue,
  validateStorageHeadValue,
  validateStorageSnapshotManifestValue,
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
        validateStorageAccountDocValue(stored.doc),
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

export const seedFreshStorageEpoch = async (options: {
  sourceDb: RuntimeDbLike;
  targetDb: RuntimeDbLike;
  snapshotHeight: number;
}): Promise<StorageEpochSeedStats> => {
  const head = await readValidatedOrNull(options.sourceDb, KEY_HEAD, validateStorageHeadValue);
  if (!head) return { liveBytes: 0, snapshotBytes: 0, frameBytes: 0, docCount: 0 };
  assertStorageSchemaVersion(head.schemaVersion, 'epoch-source-head');
  const latestHeight = Math.max(0, Math.floor(Number(head.latestHeight ?? 0)));
  if (latestHeight > 0 && options.snapshotHeight !== latestHeight) {
    throw new Error(
      `STORAGE_EPOCH_SEED_REQUIRES_LATEST_SNAPSHOT: snapshot=${options.snapshotHeight} latest=${latestHeight}`,
    );
  }

  // Rotation is allowed only at a materialized head, so no overlay window crosses
  // the epoch boundary. The bounded prior WAL epoch stays immutable until deletion.
  const livePrefixes = [
    Buffer.from([KEY_LIVE_ENTITY]),
    Buffer.from([KEY_LIVE_ENTITY_FIELD]),
    Buffer.from([KEY_LIVE_ENTITY_BRANCH]),
    Buffer.from([KEY_LIVE_ENTITY_LEAF]),
    Buffer.from([KEY_LIVE_ACCOUNT]),
    Buffer.from([KEY_LIVE_ACCOUNT_FIELD]),
    Buffer.from([KEY_LIVE_ACCOUNT_BRANCH]),
    Buffer.from([KEY_LIVE_ACCOUNT_LEAF]),
    Buffer.from([KEY_LIVE_BOOK]),
    Buffer.from([KEY_LIVE_BOOK_BRANCH]),
    Buffer.from([KEY_LIVE_BOOK_LEAF]),
    Buffer.from([KEY_CERTIFIED_BOARD_NODE]),
    Buffer.from([KEY_ACCOUNT_J_CLAIM_NODE]),
  ];
  let liveBytes = 0;
  let docCount = 0;

  for (const prefix of livePrefixes) {
    const copied = await copyKeyRange(options.sourceDb, options.targetDb, { prefix });
    liveBytes += copied.bytes;
    docCount += copied.count;
  }

  const batch = options.targetDb.batch();
  batch.put(
    KEY_HEAD,
    encodeBuffer({
      ...head,
      latestMaterializedHeight: options.snapshotHeight,
      latestSnapshotHeight: options.snapshotHeight,
      epochReplayBytes: 0,
      retainedWalBytes: 0,
    } satisfies StorageHead),
  );
  await writeBatch(batch);

  return { liveBytes, snapshotBytes: 0, frameBytes: 0, docCount };
};

export const listSnapshotHeights = async (db: RuntimeDbLike): Promise<number[]> => {
  const heights: number[] = [];
  for await (const key of iterateKeys(db, { prefix: Buffer.from([KEY_SNAPSHOT_MANIFEST]) })) {
    heights.push(parseSnapshotManifestHeight(key));
  }
  return heights.sort((left, right) => left - right);
};

const snapshotBodyFamilies = [
  { label: 'entity', prefix: KEY_SNAPSHOT_ENTITY, exactBytes: 41 },
  { label: 'account', prefix: KEY_SNAPSHOT_ACCOUNT, exactBytes: 73 },
  { label: 'replica-meta', prefix: KEY_SNAPSHOT_REPLICA_META, exactBytes: 73 },
] as const;

const readSnapshotBodyHeights = async (db: RuntimeDbLike): Promise<Set<number>> => {
  const heights = new Set<number>();
  for (const family of snapshotBodyFamilies) {
    for await (const key of iterateKeys(db, { prefix: Buffer.from([family.prefix]) })) {
      if (key.byteLength !== family.exactBytes) {
        throw new Error(`STORAGE_SNAPSHOT_BODY_KEY_INVALID: family=${family.label} bytes=${key.byteLength}`);
      }
      const height = decodeHeight(key);
      if (!Number.isSafeInteger(height) || height <= 0) {
        throw new Error(`STORAGE_SNAPSHOT_BODY_HEIGHT_INVALID: family=${family.label} height=${height}`);
      }
      heights.add(height);
    }
  }
  for await (const key of iterateKeys(db, { prefix: Buffer.from([KEY_SNAPSHOT_BOOK]) })) {
    const pairBytes = key.byteLength >= 43 ? key.readUInt16BE(41) : -1;
    if (pairBytes < 0 || key.byteLength !== 43 + pairBytes) {
      throw new Error(`STORAGE_SNAPSHOT_BODY_KEY_INVALID: family=book bytes=${key.byteLength}`);
    }
    const height = decodeHeight(key);
    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new Error(`STORAGE_SNAPSHOT_BODY_HEIGHT_INVALID: family=book height=${height}`);
    }
    heights.add(height);
  }
  for await (const key of iterateKeys(db, { prefix: Buffer.from([KEY_SNAPSHOT_GRAPH]) })) {
    if (key.byteLength <= 10) throw new Error('STORAGE_SNAPSHOT_BODY_KEY_INVALID: family=graph');
    heights.add(decodeHeight(key));
  }
  return heights;
};

const pruneUnpublishedSnapshots = async (
  db: RuntimeDbLike,
  onPersistenceBoundary?: StoragePersistenceBoundaryHook,
): Promise<number> => {
  const head = await readValidatedOrNull(db, KEY_HEAD, validateStorageHeadValue);
  if (!head) throw new Error('STORAGE_SNAPSHOT_CLEANUP_HEAD_MISSING');
  assertStorageSchemaVersion(head.schemaVersion, 'snapshot-cleanup-head');
  const latestHeight = Number(head.latestHeight);
  const publishedHeight = Number(head.latestSnapshotHeight);
  if (
    !Number.isSafeInteger(latestHeight) || latestHeight < 0 ||
    !Number.isSafeInteger(publishedHeight) || publishedHeight < 0
  ) {
    throw new Error(`STORAGE_SNAPSHOT_CLEANUP_HEAD_INVALID: latest=${latestHeight} snapshot=${publishedHeight}`);
  }
  if (publishedHeight > latestHeight) {
    throw new Error(`STORAGE_VERIFY_SNAPSHOT_AFTER_HEAD: snapshot=${publishedHeight} latest=${latestHeight}`);
  }

  const manifestHeights = await listSnapshotHeights(db);
  const manifestSet = new Set(manifestHeights);
  for (const height of manifestHeights) {
    if (height > latestHeight) {
      throw new Error(`STORAGE_SNAPSHOT_MANIFEST_AFTER_HEAD: snapshot=${height} latest=${latestHeight}`);
    }
    const manifest = await readValidatedOrNull(
      db,
      keySnapshotManifest(height),
      validateStorageSnapshotManifestValue,
    );
    if (!manifest || manifest.height !== height) {
      throw new Error(
        `STORAGE_VERIFY_SNAPSHOT_MANIFEST_HEIGHT_MISMATCH: key=${height} manifest=${String(manifest?.height)}`,
      );
    }
    if (!Number.isSafeInteger(manifest.docCount) || manifest.docCount < 0) {
      throw new Error(`STORAGE_SNAPSHOT_MANIFEST_DOC_COUNT_INVALID: height=${height} count=${manifest.docCount}`);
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
  const liveDocPrefixes = [
    Buffer.from([KEY_LIVE_ENTITY]),
    Buffer.from([KEY_LIVE_ACCOUNT]),
    Buffer.from([KEY_LIVE_BOOK]),
  ];

  let written = 0;
  let bytes = 0;
  for (const prefix of liveDocPrefixes) {
    const copied = await copyKeyRange(sourceDb, targetDb, { prefix }, (key) => {
      if (key[0] === KEY_LIVE_ENTITY) {
        return Buffer.concat([Buffer.from([KEY_SNAPSHOT_ENTITY]), encodeHeight(height), key.subarray(1)]);
      }
      if (key[0] === KEY_LIVE_BOOK) {
        return Buffer.concat([Buffer.from([KEY_SNAPSHOT_BOOK]), encodeHeight(height), key.subarray(1)]);
      }
      if (key[0] === KEY_LIVE_ACCOUNT) {
        return Buffer.concat([Buffer.from([KEY_SNAPSHOT_ACCOUNT]), encodeHeight(height), key.subarray(1)]);
      }
      return null;
    }, async () => onPersistenceBoundary?.('after-snapshot-body-batch'));
    written += copied.count;
    bytes += copied.bytes;
  }
  for (const graphTag of [
    KEY_LIVE_ENTITY_FIELD,
    KEY_LIVE_ENTITY_BRANCH,
    KEY_LIVE_ENTITY_LEAF,
    KEY_LIVE_BOOK_BRANCH,
    KEY_LIVE_BOOK_LEAF,
    KEY_LIVE_ACCOUNT_FIELD,
    KEY_LIVE_ACCOUNT_BRANCH,
    KEY_LIVE_ACCOUNT_LEAF,
    KEY_CERTIFIED_BOARD_NODE,
    KEY_ACCOUNT_J_CLAIM_NODE,
  ] as const) {
    const copied = await copyKeyRange(
      sourceDb,
      targetDb,
      { prefix: Buffer.from([graphTag]) },
      key => keySnapshotGraph(height, key),
      async () => onPersistenceBoundary?.('after-snapshot-body-batch'),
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
    async () => onPersistenceBoundary?.('after-snapshot-body-batch'),
  );
  written += runtimeMachine.count;
  bytes += runtimeMachine.bytes;
  const replicaMetas = await copyKeyRange(
    sourceDb,
    targetDb,
    { prefix: Buffer.from([KEY_LIVE_REPLICA_META]) },
    (key) => Buffer.concat([
      Buffer.from([KEY_SNAPSHOT_REPLICA_META]),
      encodeHeight(height),
      key.subarray(1),
    ]),
    async () => onPersistenceBoundary?.('after-snapshot-body-batch'),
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
