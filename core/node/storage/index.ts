/**
 * Storage composition root for the bounded authoritative WAL and disposable live views.
 * Key entrypoint: saveEnvToDB commits the Runtime WAL before cache publication.
 * Human-audit importance: 100/100 — this is the crash-consistency boundary.
 */
import { getPerfMs } from '../../support/time';
import { auditEntityStateRootAtCheckpoint } from '../../entity/consensus/state-root';
import { decodeValidatedBuffer, encodeBuffer, encodeBufferAsIs, writeBatch } from './codec/codec';
import { buffersEqual } from '../../protocol/serialization';
import { canonicalizeBinaryPayload, withSharedBinaryProjection } from '../../protocol/serialization/binary-codec';
import {
  boundedStorageRowsBytes,
  prepareBoundedStorageValueRows,
} from './codec/bounded-value';
import { readRequiredRaw, deleteKeyRange, iterateKeys, readRawMany, readRawOrNull, withReadProgress } from './database/level';
import {
  computeStorageFrameHash,
  computeStoragePostStateHash,
  computeRuntimePostStateComponentDigests,
} from './hashes';
import { computeCanonicalStateHashes } from './canonical-hash';
import { createSnapshot, listSnapshotHeights, maybeRotateSnapshots, pruneWalBeforeHeight } from './database/lifecycle';
import {
  buildBookDeletionsFromOverlay,
  buildDocPuts,
  buildEntityStatePuts,
  prepareStorageOverlay,
  storageRefsFromOverlay,
} from './schema/overlay-docs';
import { storageOverlayRecordKey } from '../../protocol/state/overlay';
import { applyCertifiedEntityHeadPlan, buildRuntimeCheckpointHeadPlan } from '../../entity/consensus/certified-head-plan';
import { readStorageFrameRecord, readStorageHead } from './read/read';
import {
  AUXILIARY_NODE_TAGS,
  KEY_HEAD,
  LIVE_STATE_TAGS,
  STORAGE_SCHEMA_VERSION,
  ZERO_FRAME_HASH,
  keyFrame,
  keyLiveReplicaMetaPrefix,
  keyCertifiedBoardNodePrefix,
} from './keys';
import {
  areStorageCheckpointReplicasQuiescent,
  buildLiveReplicaMetaPlan,
  buildStorageLiveReplicaMetaCommitment,
  buildStorageReplicaMetaCommitmentFromCheckpointPlan,
  summarizeStorageReplicaMetaHeads,
} from './replica/replicas';
import { createStructuredLogger } from '../../support/logger';
import { cumulativeMarksToDurations } from '../../support/performance/profile';
import type { FrameLogEntry } from '../../types/logging';
import type { RuntimeReplica, RoutedEntityInput, RuntimeInput } from '../../runtime/types';
import type { EntityContextPayloadHash } from '../../protocol/hashes';
import { readRuntimeFrameEventsReadonly } from '../../runtime/observability/env-events';
import { getCertifiedBoardNodeStore, hashCertifiedBoardNode } from '../../jurisdiction/machine/board-registry';
import { buildStorageRuntimeMachineSnapshot, buildReplayVerifiableRuntimePostStateView } from './wal/snapshot';
import { verifyStorageSnapshotIntegrity } from './read/verify';
import { verifyLiveStorageIntegrity } from './read/integrity/live';
import {
  validatePersistedCertifiedBoardPathNode,
} from './schema/authoritative-schema';
import { assertTypeScriptStorageNamespaces } from './read/integrity/native-authority';
import type {
  PerfDeps,
  RuntimeDbLike,
  StorageDoc,
  StorageDocRef,
  RuntimeFrame,
  StorageHead,
  StoragePersistenceBoundaryHook,
  StoragePersistenceProgressHook,
  StorageReplicaLookup,
} from './types';
import { resolveStorageRuntimeConfig, type ResolvedStorageRuntimeConfig } from './database/config';
import { prepareStorageBookGraphWrite } from './commit/book-graph';
import { prepareLiveStateGraph } from './commit/live-state-graph';
import {
  prepareRuntimeOutputRows,
  readRuntimeOutputIndex,
  type RuntimeOutputCommitment,
  type RuntimeOutputIndex,
} from './wal/outbox-payload';
import { prepareEntityContextPayloadRows } from './wal/entity-context-payload';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import {
  clearRuntimeMachineGraphCache,
  getLastWrittenFrame,
  prepareRuntimeMachineGraphWrite,
  rememberLastWrittenFrame,
} from './wal/runtime-machine-graph';
import { preparePathKeyedAuxiliaryRows, type AuxiliaryTreeOwner } from './schema/nodes/path-keyed-auxiliary-nodes';
import { appendRuntimeActivityViewFrame } from './history/runtime-activity-view';
export { resolveStorageRuntimeConfig } from './database/config';
export { inspectStorage } from './read/inspect';
export { seedFreshStorageEpoch, seedFreshWalEpoch } from './database/lifecycle';
export {
  listArchivedWalEpochs,
} from './database/epoch-archive';
export { computeStorageFrameHash, computeStoragePostStateHash } from './hashes';
export { verifyStorageSnapshotAtHeight } from './read/verify';
export {
  findStorageLatestSnapshotAtOrBelow,
  listStorageSnapshotEntityIds,
  listStorageSnapshotHeights,
  listStorageSnapshotReplicaMetas,
  listStorageReplicaMetas,
  loadEntityStatesAtHeightFromStorage,
  readStorageFrameRecord,
  readStorageFramePayloads,
  readStorageHead,
} from './read/read';
export { verifyStorageTailIntegrity } from './read/verify';
export { replaceRestoredStorageBase } from './database/restore-import';

export type { StorageEntityViewPage } from './read/read';

export type {
  RuntimeDbLike,
  RuntimeFramePayloads,
  StorageAccountDoc,
  RuntimeFrame,
  StorageHead,
  StoragePersistenceBoundary,
  StoragePersistenceProgressHook,
} from './types';

const storageLog = createStructuredLogger('runtime.storage');

const defaultStorageHead = (config: ResolvedStorageRuntimeConfig): StorageHead => ({
  schemaVersion: STORAGE_SCHEMA_VERSION,
  latestHeight: 0,
  latestMaterializedHeight: 0,
  latestSnapshotHeight: 0,
  snapshotPeriodFrames: config.snapshotPeriodFrames,
  retainSnapshots: config.retainSnapshots,
  epochMaxBytes: config.epochMaxBytes,
  accountMerkleRadix: config.accountMerkleRadix,
  epochReplayBytes: 0,
  retainedWalBytes: 0,
});

const readHead = async (db: RuntimeDbLike, config: ResolvedStorageRuntimeConfig): Promise<StorageHead> =>
  (await readStorageHead(db)) ?? defaultStorageHead(config);

const clearCurrentRecoveryState = async (db: RuntimeDbLike): Promise<void> => {
  const fence = db.batch();
  fence.del(KEY_HEAD);
  await writeBatch(fence);
  for (const tag of [...LIVE_STATE_TAGS, ...AUXILIARY_NODE_TAGS]) {
    await deleteKeyRange(db, { prefix: Buffer.from([tag]) });
  }
};

export const storageHeadsEqual = (left: StorageHead, right: StorageHead): boolean =>
  left.schemaVersion === right.schemaVersion &&
  left.latestHeight === right.latestHeight &&
  left.latestMaterializedHeight === right.latestMaterializedHeight &&
  left.latestSnapshotHeight === right.latestSnapshotHeight &&
  left.snapshotPeriodFrames === right.snapshotPeriodFrames &&
  left.retainSnapshots === right.retainSnapshots &&
  left.epochMaxBytes === right.epochMaxBytes &&
  left.accountMerkleRadix === right.accountMerkleRadix &&
  left.epochReplayBytes === right.epochReplayBytes &&
  left.retainedWalBytes === right.retainedWalBytes;

type AuxiliaryPathFamily = Readonly<{
  prefix: Buffer;
  validate: (value: unknown) => Readonly<{ hash: string; node: unknown }>;
  hashNode: (node: never) => string;
  code: string;
}>;

const AUXILIARY_PATH_FAMILIES = [
  {
    prefix: keyCertifiedBoardNodePrefix(),
    validate: validatePersistedCertifiedBoardPathNode,
    hashNode: hashCertifiedBoardNode as (node: never) => string,
    code: 'CERTIFIED_BOARD_PATH_NODE',
  },
] as const satisfies readonly AuxiliaryPathFamily[];

const validateAuxiliaryPathValue = (value: Buffer, family: AuxiliaryPathFamily): void => {
  const decoded = decodeValidatedBuffer(value, family.validate);
  const actual = family.hashNode(decoded.node as never);
  if (actual !== decoded.hash) {
    throw new Error(`${family.code}_CORRUPT:${decoded.hash}:${actual}`);
  }
};

/** Makes one key prefix of the current cache equal to the WAL; without a batch it only compares. */
const synchronizePrefix = async (
  walDb: RuntimeDbLike,
  currentDb: RuntimeDbLike,
  prefix: Buffer,
  batch?: ReturnType<RuntimeDbLike['batch']>,
  family?: AuxiliaryPathFamily,
): Promise<boolean> => {
  const authoritativeKeys = new Set<string>();
  let changed = false;
  for await (const key of iterateKeys(walDb, { prefix })) {
    const authoritative = await readRequiredRaw(walDb, key);
    if (family) validateAuxiliaryPathValue(authoritative, family);
    authoritativeKeys.add(key.toString('hex'));
    if ((await readRawOrNull(currentDb, key))?.equals(authoritative)) continue;
    batch?.put(key, authoritative);
    changed = true;
  }
  for await (const key of iterateKeys(currentDb, { prefix })) {
    if (authoritativeKeys.has(key.toString('hex'))) continue;
    batch?.del(key);
    changed = true;
  }
  return changed;
};

const assertCurrentProjectionIntegrity = async (
  currentDb: RuntimeDbLike,
  walDb: RuntimeDbLike,
  walHead: StorageHead,
): Promise<void> => {
  await verifyLiveStorageIntegrity(currentDb);
  const materializedHeight = walHead.latestMaterializedHeight;
  if (materializedHeight > 0) {
    const frame = await readStorageFrameRecord(walDb, materializedHeight);
    if (!frame?.canonicalEntityHashes || !frame.canonicalStateHash) {
      throw new Error(
        `STORAGE_CURRENT_PROJECTION_CANONICAL_ROOTS_MISSING:height=${materializedHeight}`,
      );
    }
  }

  for (const family of AUXILIARY_PATH_FAMILIES) {
    if (await synchronizePrefix(walDb, currentDb, family.prefix, undefined, family)) {
      throw new Error(`STORAGE_CURRENT_NODE_PROJECTION_MISMATCH:${family.code}`);
    }
  }
};

export type StorageRecoveryDiagnostics = {
  /**
   * `headChanged` selects the projection-rebuild path. It was designed for a
   * cold start, so a per-frame append must never reach it. Report the decision
   * and the cost of each rebuild step instead of inferring either from a
   * frame's total open time.
   */
  headsMatch: boolean;
  headChanged: boolean;
  verifiedCurrent: boolean;
  stages: Record<string, number>;
};

const EMPTY_STORAGE_RECOVERY: { recovered: boolean; diagnostics: StorageRecoveryDiagnostics } = {
  recovered: false,
  diagnostics: { headsMatch: true, headChanged: false, verifiedCurrent: false, stages: {} },
};

// The production caller owns the storage writer lock. A matching, verified
// current projection needs one check per call; no rows change on that path.
// Missing, lagging or corrupt projections must be checked again after their
// replacement and HEAD publication, never blessed by the WAL alone.
export const recoverStorageDbFromWal = async (options: {
  db: RuntimeDbLike;
  walDb: RuntimeDbLike;
  config: ResolvedStorageRuntimeConfig;
  onPersistenceProgress?: StoragePersistenceProgressHook;
}): Promise<{ recovered: boolean; diagnostics: StorageRecoveryDiagnostics }> => {
  await assertTypeScriptStorageNamespaces(options.walDb);
  const recoveryStages: Record<string, number> = {};
  let stageStartedAt = getPerfMs();
  const markRecoveryStage = (name: string): void => {
    const now = getPerfMs();
    recoveryStages[name] = (recoveryStages[name] ?? 0) + (now - stageStartedAt);
    stageStartedAt = now;
  };
  const diagnosticsOf = (
    headsMatch: boolean,
    headChanged: boolean,
    verifiedCurrent: boolean,
  ): StorageRecoveryDiagnostics => ({
    headsMatch,
    headChanged,
    verifiedCurrent,
    stages: recoveryStages,
  });
  const walHead = await readHead(options.walDb, options.config);
  const rawCurrentHead = await readRawOrNull(options.db, KEY_HEAD);
  const currentHead = rawCurrentHead ? await readHead(options.db, options.config) : defaultStorageHead(options.config);
  const walLatestHeight = walHead.latestHeight;
  const currentLatestHeight = currentHead.latestHeight;
  const walMaterializedHeight = walHead.latestMaterializedHeight;
  const currentMaterializedHeight = currentHead.latestMaterializedHeight;
  const walSnapshotHeight = walHead.latestSnapshotHeight;
  options.onPersistenceProgress?.('recovery-heads-read');
  markRecoveryStage('headsRead');

  if (
    currentLatestHeight > walLatestHeight ||
    currentMaterializedHeight > walMaterializedHeight ||
    currentHead.latestSnapshotHeight > walSnapshotHeight
  ) {
    throw new Error(
      `STORAGE_CURRENT_AHEAD_OF_WAL: ` +
        `current=${currentLatestHeight}/${currentMaterializedHeight}/${currentHead.latestSnapshotHeight} ` +
        `wal=${walLatestHeight}/${walMaterializedHeight}/${walSnapshotHeight}`,
    );
  }
  if (walLatestHeight === 0) {
    return { recovered: false, diagnostics: diagnosticsOf(false, false, false) };
  }

  const headsMatch = Boolean(rawCurrentHead) && storageHeadsEqual(walHead, currentHead);
  let currentProjectionInvalid = false;
  if (headsMatch) {
    try {
      await assertCurrentProjectionIntegrity(
        options.db,
        options.walDb,
        walHead,
      );
      options.onPersistenceProgress?.('recovery-current-verified');
    } catch (error) {
      currentProjectionInvalid = true;
      storageLog.info('current_projection.rebuilding_from_wal', {
        error: error instanceof Error ? error.message : String(error),
        height: currentMaterializedHeight,
      });
      options.onPersistenceProgress?.('recovery-current-invalid');
    }
    markRecoveryStage('verifyCurrent');
  }
  const resetFromWal =
    !rawCurrentHead ||
    currentMaterializedHeight < walSnapshotHeight ||
    currentProjectionInvalid;
  let recovered = false;
  if (resetFromWal) {
    if (walSnapshotHeight > 0) {
      await verifyStorageSnapshotIntegrity(options.walDb, walHead);
      options.onPersistenceProgress?.('recovery-snapshot-verified');
    }
    await clearCurrentRecoveryState(options.db);
    options.onPersistenceProgress?.('recovery-current-cleared');
    markRecoveryStage('resetFromWal');
    recovered = true;
  }

  const batch = options.db.batch();
  const headChanged = !rawCurrentHead || !headsMatch || currentProjectionInvalid;
  let projectionChanged = false;
  if (headChanged) {
    // The Runtime WAL commits before the rebuildable current projection cache. The
    // normal append path writes both DBs; only lagging-cache recovery scans and
    // reconciles the live owner/path rows.
    for (const tag of LIVE_STATE_TAGS) {
      if (await synchronizePrefix(options.walDb, options.db, Buffer.from([tag]), batch)) projectionChanged = true;
    }
    for (const family of AUXILIARY_PATH_FAMILIES) {
      if (await synchronizePrefix(options.walDb, options.db, family.prefix, batch, family)) projectionChanged = true;
    }
    markRecoveryStage('syncProjection');
  }
  options.onPersistenceProgress?.('recovery-projection-synchronized');
  if (projectionChanged) {
    await writeBatch(batch);
    options.onPersistenceProgress?.('recovery-current-nodes-written');
    markRecoveryStage('writeRecoveredNodes');
    recovered = true;
  }
  if (headChanged) {
    // HEAD is the publication fence for the rebuilt cache and must be last.
    const headBatch = options.db.batch();
    headBatch.put(KEY_HEAD, encodeBuffer(walHead));
    await writeBatch(headBatch);
    options.onPersistenceProgress?.('recovery-current-head-published');
    markRecoveryStage('publishHead');
    recovered = true;
  }
  const reverified = resetFromWal || headChanged;
  if (reverified) {
    await assertCurrentProjectionIntegrity(
      options.db,
      options.walDb,
      walHead,
    );
    options.onPersistenceProgress?.('recovery-current-reverified');
    markRecoveryStage('reverifyCurrent');
  }
  return {
    recovered,
    diagnostics: diagnosticsOf(headsMatch, headChanged, headsMatch || reverified),
  };
};

export type StorageFrameSaveResult = {
  materialized: boolean;
  materializedOverlayKeys: readonly string[];
  staleWriterStopped?: boolean;
  latestSnapshotHeight?: number;
  retainedWalBytes?: number;
  snapshotCreated?: boolean;
  snapshotBytes?: number;
  walPrunedBytes?: number;
  epochRotated?: boolean;
  epochDbRotated?: boolean;
  persistencePerfMs?: StoragePersistencePerf;
};

type StoragePersistencePerf = {
  /**
   * Time owned by the Runtime storage wrapper rather than the canonical
   * LevelDB commit itself. Keeping this split explicit prevents a slow lock,
   * projection, or post-commit cleanup from being blamed on LevelDB.
   */
  outerStages?: Record<string, number>;
  /**
   * Split of the `open` window: two cached db handles plus one recovery
   * decision. `openDecision.headChanged` selects the cold projection-rebuild
   * path, which must never be taken by a live append.
   */
  openStages?: Record<string, number>;
  openDecision?: {
    headsMatch: boolean;
    headChanged: boolean;
    verifiedCurrent: boolean;
    recovered: boolean;
  };
  outerTotal?: number;
  open: number;
  planning: number;
  planningStages: Record<string, number>;
  prepare: number;
  prepareStages: Record<string, number>;
  authoritativeWrite: number;
  walSync?: boolean;
  currentCacheWrite: number;
  postCommit: number;
  snapshot: number;
  total: number;
};

export type StorageFrameSaveOptions = {
  env: RuntimeReplica;
  stateHash?: string;
  currentFrameInput?: RuntimeInput;
  currentFrameOutputs?: RoutedEntityInput[];
  entityContexts: Map<string, import('../../types/entity/infra-context').EntityInfraContext>;
  /**
   * True only for the live Runtime commit that just applied these objects.
   * Recovery, tests, and any other writer keep the default full parse.
   */
  inProcessInfraValidated?: boolean;
  tryOpenDb: (env: RuntimeReplica) => Promise<boolean>;
  getRuntimeDb: (env: RuntimeReplica) => RuntimeDbLike;
  tryOpenRuntimeWalDb: (env: RuntimeReplica) => Promise<boolean>;
  getRuntimeWalDb: (env: RuntimeReplica) => RuntimeDbLike;
  rotateEpochDb?: (
    env: RuntimeReplica,
    snapshotHeight: number,
    timestamp: number,
    onProgress?: (stage: string) => void,
  ) => Promise<boolean | void>;
  stopStaleWriterOnHeadAhead?: boolean;
  /** Exact materialization override used by recovery import to preserve recorded epoch boundaries. */
  forceMaterialize?: boolean;
  /** Suppress physical epoch rotation for ephemeral recovery staging without mutating durable config. */
  suppressEpochRotation?: boolean;
  onPersistenceBoundary?: StoragePersistenceBoundaryHook;
  onPersistenceProgress?: StoragePersistenceProgressHook;
  /**
   * Internal crash-proof seam. Captures the exact frame identity before the
   * authoritative write starts, so an apply-then-reject result can be proven
   * against bytes read back from the WAL before publishing the candidate.
   */
  onAuthoritativeFramePrepared?: (
    identity: StorageAuthoritativeFrameIdentity,
  ) => void;
} & PerfDeps;

export type StorageAuthoritativeFrameIdentity = Readonly<{
  frameHash: string;
  postStateHash: string;
  runtimeInput: RuntimeInput;
}>;

type StorageSnapshotLifecycleResult = {
  snapshotMs: number;
  snapshotDocs: number;
  snapshotBytes: number;
  prunedBytes: number;
  epochRotated: boolean;
  epochDbRotated: boolean;
  retainedWalBytes: number;
  latestSnapshotHeight: number;
};

/**
 * Snapshot publication is a second durability protocol after the frame WAL
 * commit. The new snapshot HEAD is published only after its body and manifest
 * are durable; pruning and epoch rotation happen strictly afterwards.
 */
const runStorageSnapshotLifecycle = async (
  options: StorageFrameSaveOptions,
  db: RuntimeDbLike,
  authoritativeDb: RuntimeDbLike,
  config: ResolvedStorageRuntimeConfig,
  head: StorageHead,
  nextHead: StorageHead,
  snapshotDue: boolean,
  snapshotRequiredByBytes: boolean,
): Promise<StorageSnapshotLifecycleResult> => {
  const walDb = withReadProgress(authoritativeDb, () => options.onPersistenceProgress?.('snapshot-read'));
  let snapshotMs = 0;
  let snapshotDocs = 0;
  let snapshotBytes = 0;
  let prunedBytes = 0;
  const epochRotated = snapshotRequiredByBytes;
  let epochDbRotated = false;
  let retainedWalBytes = nextHead.retainedWalBytes;
  let latestSnapshotHeight = head.latestSnapshotHeight;

  if (snapshotDue || snapshotRequiredByBytes) {
    options.onPersistenceProgress?.('snapshot-start');
    const startedAt = options.getPerfMs();
    // `prepareStorageFrameSave` reconciles WAL-vs-current once at namespace open
    // and sets `storageWalRecovered = true`. Live commits hold the sole writer
    // lock; `createSnapshot` copies strictly from authoritative `walDb` and
    // `verifyStorageSnapshotIntegrity` validates the published snapshot below.
    const snapshot = await createSnapshot(
      walDb,
      walDb,
      options.env.state.height,
      options.env.state.timestamp,
      options.onPersistenceBoundary,
    );
    snapshotDocs = snapshot.docCount;
    snapshotBytes = snapshot.bytes;
    retainedWalBytes += snapshotBytes;
    latestSnapshotHeight = options.env.state.height;
    const publishedHead = {
      ...(await readHead(walDb, config)),
      latestSnapshotHeight,
      retainedWalBytes,
    } satisfies StorageHead;
    await verifyStorageSnapshotIntegrity(walDb, publishedHead);
    const publishBatch = walDb.batch();
    publishBatch.put(KEY_HEAD, encodeBuffer(publishedHead));
    await writeBatch(publishBatch);
    await options.onPersistenceBoundary?.('after-snapshot-wal-publish');
    prunedBytes += await maybeRotateSnapshots(
      walDb,
      config.retainSnapshots,
      options.onPersistenceBoundary,
    );
    snapshotMs = options.getPerfMs() - startedAt;
    options.onPersistenceProgress?.('snapshot-done');
  }

  if (snapshotDocs > 0 && config.retainSnapshots !== Number.MAX_SAFE_INTEGER) {
    const retainedSnapshots = await listSnapshotHeights(walDb);
    const oldestRetained = retainedSnapshots[0] ?? latestSnapshotHeight;
    prunedBytes += await pruneWalBeforeHeight(
      walDb,
      oldestRetained,
      options.onPersistenceBoundary,
    );
  }

  retainedWalBytes = Math.max(0, retainedWalBytes - prunedBytes);
  if (snapshotDocs > 0 || prunedBytes > 0) {
    const latest = await readHead(walDb, config);
    const updatedHead = {
      ...latest,
      latestSnapshotHeight,
      retainedWalBytes,
    } satisfies StorageHead;
    const walUpdate = walDb.batch();
    walUpdate.put(KEY_HEAD, encodeBuffer(updatedHead));
    await writeBatch(walUpdate);
    await options.onPersistenceBoundary?.('after-snapshot-wal-head');
    const stateUpdate = db.batch();
    stateUpdate.put(KEY_HEAD, encodeBuffer(updatedHead));
    await writeBatch(stateUpdate);
    await options.onPersistenceBoundary?.('after-snapshot-current-head');
  }

  if (epochRotated && snapshotDocs > 0 && !options.suppressEpochRotation) {
    if (options.rotateEpochDb) {
      const rotated = await options.rotateEpochDb(
        options.env,
        latestSnapshotHeight,
        options.env.state.timestamp,
        options.onPersistenceProgress,
      );
      epochDbRotated = rotated !== false;
    }
    if (epochDbRotated) {
      // `rotateStorageEpochDb` seeds the new active WAL and current cache with
      // the exact matching StorageHead (epochReplayBytes: 0, exact retainedWalBytes).
      // If a custom `rotateEpochDb` returned true without resetting WAL head
      // (e.g. closing only current cache), reset epochReplayBytes on both handles.
      const rotatedWalDb = options.getRuntimeWalDb(options.env);
      const rotatedHead = await readHead(rotatedWalDb, config);
      retainedWalBytes = rotatedHead.retainedWalBytes;
      if (rotatedHead.epochReplayBytes !== 0) {
        const resetHead = { ...rotatedHead, epochReplayBytes: 0 } satisfies StorageHead;
        const batch = rotatedWalDb.batch();
        batch.put(KEY_HEAD, encodeBuffer(resetHead));
        await writeBatch(batch, { sync: true });
        await options.onPersistenceBoundary?.('after-epoch-wal-head-reset');
        // Custom mocks may close `current` while returning true without reopening;
        // production `rotateStorageEpochDb` reopens both handles with matching heads.
        const rotatedCurrentDb = (await options.tryOpenDb(options.env))
          ? options.getRuntimeDb(options.env)
          : null;
        if (rotatedCurrentDb && (rotatedCurrentDb as { status?: string }).status !== 'closed') {
          const currentBatch = rotatedCurrentDb.batch();
          currentBatch.put(KEY_HEAD, encodeBuffer(resetHead));
          await writeBatch(currentBatch);
        }
      }
    } else {
      const rotatedHead = {
        ...(await readHead(walDb, config)),
        epochReplayBytes: 0,
      } satisfies StorageHead;
      const batch = walDb.batch();
      batch.put(KEY_HEAD, encodeBuffer(rotatedHead));
      await writeBatch(batch, { sync: true });
      await options.onPersistenceBoundary?.('after-epoch-wal-head-reset');
      const currentBatch = db.batch();
      currentBatch.put(KEY_HEAD, encodeBuffer(rotatedHead));
      await writeBatch(currentBatch);
    }
    options.onPersistenceProgress?.('snapshot-epoch-rotation-done');
  }

  return {
    snapshotMs,
    snapshotDocs,
    snapshotBytes,
    prunedBytes,
    epochRotated,
    epochDbRotated,
    retainedWalBytes,
    latestSnapshotHeight,
  };
};

const buildStorageCheckpointRequest = (
  height: number,
  head: StorageHead,
  config: ResolvedStorageRuntimeConfig,
  appliedRuntimeInput: RuntimeInput,
  suppressEpochRotation?: boolean,
) => {
  const checkpointBarrierRequested = appliedRuntimeInput.runtimeTxs.some(
    tx => tx.type === 'checkpointBarrier',
  );
  const finiteEpochByteBudget =
    !suppressEpochRotation && config.epochMaxBytes !== Number.MAX_SAFE_INTEGER;
  // Retry initial snapshot/materialization every frame while floor is still 0 (W1-27 F2).
  // Testing `height === 1` left a non-quiescent frame 1 without a durable floor until height 100/10,000.
  const snapshotRequested =
    head.latestSnapshotHeight === 0 || height - head.latestSnapshotHeight >= config.snapshotPeriodFrames;
  const snapshotRequiredByBytesRequested =
    finiteEpochByteBudget && head.epochReplayBytes >= config.epochMaxBytes;
  return {
    snapshotRequested,
    snapshotRequiredByBytesRequested,
    materializationRequested:
      checkpointBarrierRequested ||
      head.latestMaterializedHeight === 0 ||
      height - head.latestMaterializedHeight >= config.materializePeriodFrames ||
      snapshotRequested ||
      snapshotRequiredByBytesRequested,
  };
};

/**
 * Resolve databases and build the deterministic frame diff before any write.
 * Everything returned here is still pre-commit and may be discarded safely.
 */
const prepareStorageFrameSave = async (options: StorageFrameSaveOptions) => {
  const config = resolveStorageRuntimeConfig(options.env);
  if (!config.enabled || options.env.infrastructure?.persistencePaused) {
    return {
      skipped: {
        materialized: false,
        materializedOverlayKeys: [],
      } satisfies StorageFrameSaveResult,
    };
  }
  const openStartedAt = options.getPerfMs();
  const [currentOpened, walOpened] = await Promise.all([
    options.tryOpenDb(options.env),
    options.tryOpenRuntimeWalDb(options.env),
  ]);
  if (!currentOpened) {
    throw new Error('STORAGE_CURRENT_DB_UNAVAILABLE');
  }
  const db = options.getRuntimeDb(options.env);
  const currentDbOpenedAt = options.getPerfMs();
  if (!walOpened) {
    throw new Error('STORAGE_RUNTIME_WAL_UNAVAILABLE');
  }
  const walDb = options.getRuntimeWalDb(options.env);
  const walDbOpenedAt = options.getPerfMs();
  const state = options.env.infrastructure ??= {};
  /*
   * Reconciling `current` against the WAL answers one question: what did this
   * process inherit on disk? It is settled when the namespace opens. This
   * process then holds the writer lock and is the only author of both DBs, so
   * a committing frame re-reading three HEADs to re-derive an answer it just
   * wrote is pure per-frame tax. Any divergence after that point is a defect
   * in this process, and a silent re-sync would hide it rather than fix it.
   */
  const recovery = state.storageWalRecovered === true
    ? EMPTY_STORAGE_RECOVERY
    : await recoverStorageDbFromWal({
      db,
      walDb,
      config,
      ...(options.onPersistenceProgress
        ? { onPersistenceProgress: options.onPersistenceProgress }
        : {}),
    });
  state.storageWalRecovered = true;
  options.onPersistenceProgress?.('opened');
  const openMs = options.getPerfMs() - openStartedAt;
  // The `open` window covers two cached db handles and one recovery decision.
  // Report that split so a rebuild taken on the append path is never read as
  // the cost of opening LevelDB.
  const openStages: Record<string, number> = {
    currentDb: currentDbOpenedAt - openStartedAt,
    walDb: walDbOpenedAt - currentDbOpenedAt,
    recovery: options.getPerfMs() - walDbOpenedAt,
    ...recovery.diagnostics.stages,
  };
  const openDecision = {
    headsMatch: recovery.diagnostics.headsMatch,
    headChanged: recovery.diagnostics.headChanged,
    verifiedCurrent: recovery.diagnostics.verifiedCurrent,
    recovered: recovery.recovered,
  };
  const head = await readHead(walDb, config);
  const appliedRuntimeInput =
    options.currentFrameInput ?? { runtimeTxs: [], entityInputs: [] };
  const canonicalAppliedRuntimeInput = canonicalizeBinaryPayload(
    appliedRuntimeInput,
    { omitSymbolKeys: true },
  ) as RuntimeInput;
  const checkpointRequest = buildStorageCheckpointRequest(
    options.env.state.height,
    head,
    config,
    canonicalAppliedRuntimeInput,
    options.suppressEpochRotation,
  );
  const checkpointEligible =
    !checkpointRequest.materializationRequested ||
    areStorageCheckpointReplicasQuiescent(options.env);
  const shouldMaterialize = options.forceMaterialize !== undefined
    ? options.forceMaterialize
    : checkpointRequest.materializationRequested && checkpointEligible;
  const snapshotDue =
    options.forceMaterialize === false ? false : checkpointRequest.snapshotRequested && checkpointEligible;
  const snapshotRequiredByBytes =
    options.forceMaterialize === false ? false : checkpointRequest.snapshotRequiredByBytesRequested && checkpointEligible;

  const planningStartedAt = options.getPerfMs();
  const planningMarks: Record<string, number> = {};
  const checkpoint = (label: string): void => {
    planningMarks[label] = options.getPerfMs() - planningStartedAt;
  };
  const frameOverlayRecords = state.currentStorageOverlayMarks instanceof Map
    ? Array.from(state.currentStorageOverlayMarks.values(), record => ({ ...record }))
    : [];
  const verbose =
    ['1', 'true'].includes(String(process.env['XLN_STORAGE_VERBOSE'] ?? '').toLowerCase()) &&
    options.env.quietRuntimeLogs !== true;
  const { overlayRecords, overlayStats } = prepareStorageOverlay(options.env, shouldMaterialize, verbose);
  const frameTouched = storageRefsFromOverlay(frameOverlayRecords);
  checkpoint('overlay');
  const checkpointedLineagePlan = shouldMaterialize
    ? buildRuntimeCheckpointHeadPlan(options.env)
    : null;
  if (shouldMaterialize) {
    for (const replica of options.env.state.eReplicas.values()) {
      auditEntityStateRootAtCheckpoint(replica.state);
    }
  }
  const lineagePlan =
    checkpointedLineagePlan ?? buildLiveReplicaMetaPlan(options.env);
  // Both plans carry the sorted live-replica lookup; building it a second
  // time was one more O(replicas log replicas) pass per frame.
  const replicaLookup = lineagePlan.lookup;
  checkpoint('lineage');
  const planningMs = options.getPerfMs() - planningStartedAt;
  const planningStages = countStorageStages('planning', planningMarks, planningMs);
  return {
    config,
    state,
    db,
    walDb,
    head,
    appliedRuntimeInput: canonicalAppliedRuntimeInput,
    snapshotDue,
    snapshotRequiredByBytes,
    shouldMaterialize,
    openStartedAt,
    openMs,
    openStages,
    openDecision,
    planningMs,
    planningStages,
    overlayRecords,
    overlayStats,
    frameTouched,
    checkpointedLineagePlan,
    lineagePlan,
    replicaLookup,
  };
};

type PreparedStorageFrameSave = Exclude<
  Awaited<ReturnType<typeof prepareStorageFrameSave>>,
  { skipped: StorageFrameSaveResult }
>;

const FRAME_ENCODE_SUBSTAGE_PROFILE =
  typeof process !== 'undefined' && process.env?.['XLN_STORAGE_FRAME_ENCODE_PROFILE'] === '1';

export const clearRuntimeDbWriteCache = (db: RuntimeDbLike): void => {
  clearRuntimeMachineGraphCache(db);
};

const resolveParentOutputIndex = async (
  walDb: RuntimeDbLike,
  height: number,
  prevFrameHash: string,
): Promise<RuntimeOutputIndex | null> => {
  const remembered = getLastWrittenFrame(walDb);
  return remembered?.hash === prevFrameHash && remembered.height === height - 1
    ? remembered.outputIndex
    : readRuntimeOutputIndex(walDb, height - 1);
};

const resolveStorageAppendPosition = async (
  options: StorageFrameSaveOptions,
  walDb: RuntimeDbLike,
  head: StorageHead,
): Promise<
  | { staleWriterStopped: true }
  | { prevFrameHash: string }
> => {
  if (options.stopStaleWriterOnHeadAhead) {
    if (head.latestHeight > options.env.state.height) {
      return { staleWriterStopped: true };
    }
    if (head.latestHeight === options.env.state.height) {
      const persisted = await readStorageFrameRecord(
        walDb,
        options.env.state.height,
      );
      if (persisted) return { staleWriterStopped: true };
    }
  }
  if (head.latestHeight !== options.env.state.height - 1) {
    throw new Error(
      `STORAGE_APPEND_INVARIANT_FAILED: refusing to write frame ` +
      `${options.env.state.height} after persisted head ${head.latestHeight}`,
    );
  }
  const remembered = getLastWrittenFrame(walDb);
  if (remembered && remembered.height === head.latestHeight && head.latestHeight > 0) {
    return { prevFrameHash: remembered.hash };
  }
  const previous =
    head.latestHeight > 0
      ? await readStorageFrameRecord(walDb, head.latestHeight)
      : null;
  if (head.latestHeight > 0 && !previous) {
    throw new Error(`STORAGE_PREV_FRAME_MISSING: height=${head.latestHeight}`);
  }
  return { prevFrameHash: previous?.frameHash ?? ZERO_FRAME_HASH };
};

const collectAuxiliaryTreeOwners = (replicas: StorageReplicaLookup): AuxiliaryTreeOwner[] =>
  [...replicas.entries()].map(([entityId, { state }]) => ({
      entityId,
      ...(state.certifiedBoardState?.boardRegistryRoot
        ? { certifiedBoardRoot: state.certifiedBoardState.boardRegistryRoot }
        : {}),
    }));

const fingerprintAuxiliaryTreeOwners = (owners: readonly AuxiliaryTreeOwner[]): string =>
  [...owners]
    .sort((left, right) => left.entityId.localeCompare(right.entityId))
    .map(owner => `${owner.entityId}=${owner.certifiedBoardRoot ?? ''}`)
    .join(';');

const preparePathKeyedAuxiliaryPlan = async (
  env: RuntimeReplica,
  walDb: RuntimeDbLike,
  shouldMaterialize: boolean,
  replicas: StorageReplicaLookup,
) => {
  // Path-keyed auxiliary trees are part of the materialized Entity/Account
  // graph. Advancing or garbage-collecting them on an ordinary WAL frame
  // would leave the durable checkpoint root pointing at deleted path nodes.
  if (!shouldMaterialize) {
    return {
      puts: [] as ReadonlyArray<Readonly<{ key: Buffer; value: Buffer }>>,
      dels: [] as readonly Buffer[],
      auxiliaryRootsFingerprint: undefined as string | undefined,
    };
  }
  const owners = collectAuxiliaryTreeOwners(replicas);
  const auxiliaryRootsFingerprint = fingerprintAuxiliaryTreeOwners(owners);
  const cachedAuxiliary = env.infrastructure?.storageAuxiliaryRootsState;
  const pendingBoard = env.infrastructure?.pendingCertifiedBoardNodes;
  const hasPendingNodes = pendingBoard instanceof Map ? pendingBoard.size > 0 : pendingBoard !== undefined;
  if (
    env.infrastructure?.storageWalRecovered === true &&
    !hasPendingNodes &&
    cachedAuxiliary?.walDb === walDb &&
    cachedAuxiliary.fingerprint === auxiliaryRootsFingerprint
  ) {
    return {
      puts: [] as ReadonlyArray<Readonly<{ key: Buffer; value: Buffer }>>,
      dels: [] as readonly Buffer[],
      auxiliaryRootsFingerprint,
    };
  }
  const projected = preparePathKeyedAuxiliaryRows({
    owners,
    certifiedBoardStore: getCertifiedBoardNodeStore(env),
  });
  const puts = projected;
  const desired = new Set(puts.map(row => row.key.toString('hex')));
  const dels: Buffer[] = [];
  for (const family of AUXILIARY_PATH_FAMILIES) {
    for await (const key of iterateKeys(walDb, { prefix: family.prefix })) {
      if (!desired.has(key.toString('hex'))) dels.push(key);
    }
  }
  return { puts, dels, auxiliaryRootsFingerprint };
};

const logReplicaMetaDebug = (
  env: RuntimeReplica,
  checkpointed: boolean,
  commitment: ReturnType<typeof buildStorageLiveReplicaMetaCommitment>,
): void => {
  if (process.env['XLN_STORAGE_DEBUG_REPLICA_META'] !== '1') return;
  storageLog.info('replica_meta.debug', {
    height: env.state.height,
    digest: commitment.digest,
    checkpoint: checkpointed,
    mempools: [...env.state.eReplicas.values()].map(replica => ({
      entityId: replica.entityId,
      txTypes: replica.mempool.map(tx => tx.type),
    })),
    heads: summarizeStorageReplicaMetaHeads(commitment.entries),
  });
};

const bookCacheKey = (entityId: string, pairId: string): string => `${entityId}\u0000${pairId}`;

const applyCacheDelta = <V>(cache: Map<string, V>, dels: Iterable<string>, puts: Iterable<readonly [string, V]>): void => {
  for (const key of dels) cache.delete(key);
  for (const [key, value] of puts) cache.set(key, value);
};

const prepareBookGraphWrites = async (
  prepared: PreparedStorageFrameSave,
  putsToMaterialize: readonly StorageDoc[],
  delsToMaterialize: readonly StorageDocRef[],
): Promise<Readonly<{
  puts: readonly Readonly<{ key: Buffer; value: Buffer }>[];
  dels: readonly Buffer[];
  cachePuts: ReadonlyMap<string, import('../../books/swap/core').BookState>;
  cacheDels: ReadonlySet<string>;
}>> => {
  const cache = prepared.state.storagePersistedBooks;
  const puts: Array<Readonly<{ key: Buffer; value: Buffer }>> = [];
  const dels: Buffer[] = [];
  const cachePuts = new Map<string, import('../../books/swap/core').BookState>();
  const cacheDels = new Set<string>();
  const bookPuts = putsToMaterialize
    .filter((doc): doc is Extract<StorageDoc, { family: 'book' }> => doc.family === 'book')
    .sort((left, right) => bookCacheKey(left.entityId, left.pairId).localeCompare(bookCacheKey(right.entityId, right.pairId)));
  for (const doc of bookPuts) {
    const key = bookCacheKey(doc.entityId, doc.pairId);
    const previous = cache?.get(key);
    const planned = await prepareStorageBookGraphWrite({
      db: prepared.db,
      entityId: doc.entityId,
      pairId: doc.pairId,
      next: doc.value,
      ...(previous !== undefined ? { previous } : {}),
    });
    puts.push(...planned.puts);
    dels.push(...planned.dels);
    cachePuts.set(key, doc.value);
    cacheDels.delete(key);
  }
  for (const ref of delsToMaterialize.filter(
    (candidate): candidate is Extract<StorageDocRef, { family: 'book' }> => candidate.family === 'book',
  )) {
    const key = bookCacheKey(ref.entityId, ref.pairId);
    const previous = cache?.get(key);
    const planned = await prepareStorageBookGraphWrite({
      db: prepared.db,
      entityId: ref.entityId,
      pairId: ref.pairId,
      next: null,
      ...(previous !== undefined ? { previous } : {}),
    });
    dels.push(...planned.dels);
    cachePuts.delete(key);
    cacheDels.add(key);
  }
  return { puts, dels, cachePuts, cacheDels };
};

const prepareStorageStateCommitments = async (
  options: StorageFrameSaveOptions,
  prepared: PreparedStorageFrameSave,
  checkpoint: (label: string) => void,
) => {
  const {
    db,
    walDb,
    state,
    config,
    shouldMaterialize,
    overlayRecords,
    checkpointedLineagePlan,
    lineagePlan,
    replicaLookup,
  } = prepared;
  const materializedTouched = shouldMaterialize
    ? storageRefsFromOverlay(overlayRecords)
    : null;
  const materializedPuts = materializedTouched
    ? buildDocPuts(options.env, materializedTouched, replicaLookup)
    : [];
  const materializedEntityStates = materializedTouched
    ? buildEntityStatePuts(options.env, materializedTouched, replicaLookup)
    : [];
  const materializedDels = shouldMaterialize
    ? buildBookDeletionsFromOverlay(overlayRecords)
    : [];
  const liveStateGraph = shouldMaterialize
    ? await prepareLiveStateGraph({
        db,
        puts: materializedPuts,
        entityStates: materializedEntityStates,
        dels: materializedDels,
        ...(state.storagePersistedAccounts
          ? { previousAccounts: state.storagePersistedAccounts }
          : {}),
        ...(state.storagePersistedEntities
          ? { previousEntities: state.storagePersistedEntities }
          : {}),
      })
    : null;
  options.onPersistenceProgress?.('materialized-graph-built');
  checkpoint('materializedGraph');

  const bookGraphWrites = shouldMaterialize
    ? await prepareBookGraphWrites(prepared, materializedPuts, materializedDels)
    : {
        puts: [],
        dels: [],
        cachePuts: new Map(),
        cacheDels: new Set<string>(),
      };
  checkpoint('bookGraph');

  const canonicalHashDue = shouldMaterialize || (
    config.canonicalHashPeriodFrames > 0 &&
    (options.env.state.height === 1 ||
      options.env.state.height % config.canonicalHashPeriodFrames === 0)
  );
  const runtimeComponentDigests = computeRuntimePostStateComponentDigests(
    buildReplayVerifiableRuntimePostStateView(options.env),
  );
  const runtimeMachine = shouldMaterialize
    ? buildStorageRuntimeMachineSnapshot(options.env)
    : undefined;
  const runtimeMachineGraph = runtimeMachine
    ? await prepareRuntimeMachineGraphWrite(walDb, runtimeMachine)
    : null;
  checkpoint('runtimeMachine');
  const canonicalStateHashes = canonicalHashDue
    ? computeCanonicalStateHashes(options.env, replicaLookup)
    : null;
  options.onPersistenceProgress?.('canonical-hashes-built');
  checkpoint('canonicalHashes');

  const replicaMetaCommitment = checkpointedLineagePlan
    ? buildStorageReplicaMetaCommitmentFromCheckpointPlan(
        options.env,
        lineagePlan,
      )
    : buildStorageLiveReplicaMetaCommitment(options.env);
  const replicaMetaEntries = checkpointedLineagePlan
    ? replicaMetaCommitment.entries
    : [];
  logReplicaMetaDebug(
    options.env,
    checkpointedLineagePlan !== null,
    replicaMetaCommitment,
  );
  const liveReplicaMetaKeys = checkpointedLineagePlan
    ? new Set(replicaMetaEntries.map(entry => entry.key.toString('hex')))
    : state.storageReplicaMetaKeys instanceof Set
      ? new Set(state.storageReplicaMetaKeys)
      : new Set<string>();
  checkpoint('replicaCommitment');
  const staleReplicaMetaKeys: Buffer[] = [];
  const cachedReplicaMetaKeys =
    state.storageReplicaMetaKeys instanceof Set
      ? state.storageReplicaMetaKeys
      : null;
  if (checkpointedLineagePlan && cachedReplicaMetaKeys) {
    for (const keyHex of cachedReplicaMetaKeys) {
      if (!liveReplicaMetaKeys.has(keyHex)) {
        staleReplicaMetaKeys.push(Buffer.from(keyHex, 'hex'));
      }
    }
  } else if (checkpointedLineagePlan) {
    for await (
      const key of iterateKeys(walDb, {
        prefix: keyLiveReplicaMetaPrefix(),
      })
    ) {
      if (!liveReplicaMetaKeys.has(key.toString('hex'))) {
        staleReplicaMetaKeys.push(Buffer.from(key));
      }
    }
  }
  checkpoint('replicaMetaScan');
  options.onPersistenceProgress?.('replica-metadata-read');
  return {
    liveStateGraph,
    runtimeComponentDigests,
    runtimeMachineGraph,
    canonicalStateHashes,
    replicaMetaCommitment,
    replicaMetaEntries,
    liveReplicaMetaKeys,
    staleReplicaMetaKeys,
    bookGraphWrites,
  };
};

type PreparedStorageCommitments = Awaited<
  ReturnType<typeof prepareStorageStateCommitments>
>;

type StorageFrameTouchSummary = {
  frameLogs: readonly FrameLogEntry[];
  touchedEntities: string[];
  touchedAccounts: Array<{ entityId: string; counterpartyId: string }>;
  touchedBookEntities: string[];
};

const summarizeStorageFrameTouches = (
  options: StorageFrameSaveOptions,
  prepared: PreparedStorageFrameSave,
): StorageFrameTouchSummary => ({
  frameLogs: readRuntimeFrameEventsReadonly(options.env),
  touchedEntities: [...prepared.frameTouched.touchedEntities.values()].sort(),
  touchedAccounts: [...prepared.frameTouched.touchedAccounts.values()]
    .filter(
      (ref): ref is Extract<StorageDocRef, { family: 'account' }> =>
        ref.family === 'account',
    )
    .map(ref => ({
      entityId: ref.entityId,
      counterpartyId: ref.counterpartyId,
    })),
  touchedBookEntities:
    [...prepared.frameTouched.touchedBookEntities.values()].sort(),
});

const buildStorageRuntimeFrame = (
  options: StorageFrameSaveOptions,
  prepared: PreparedStorageFrameSave,
  commitments: PreparedStorageCommitments,
  prevFrameHash: string,
  touches: StorageFrameTouchSummary,
  runtimeOutputs: RuntimeOutputCommitment,
  entityContextRefs: ReadonlyMap<string, EntityContextPayloadHash>,
  runtimeMachineRoot: import('./types').RuntimeMachineGraphRoot | undefined,
): Omit<RuntimeFrame, 'frameHash'> => {
  const { appliedRuntimeInput, shouldMaterialize } = prepared;
  return {
    height: options.env.state.height,
    timestamp: options.env.state.timestamp,
    prevFrameHash,
    replicaMetaDigest: commitments.replicaMetaCommitment.digest,
    postStateHash: computeStoragePostStateHash({
      height: options.env.state.height,
      timestamp: options.env.state.timestamp,
      replicaMetaDigest: commitments.replicaMetaCommitment.digest,
      runtimeComponentDigests: commitments.runtimeComponentDigests,
      runtimeOutputCount: runtimeOutputs.count,
      runtimeOutputsDigest: runtimeOutputs.digest,
    }),
    materializedState: shouldMaterialize,
    ...(commitments.canonicalStateHashes
      ? {
          canonicalStateHash:
            commitments.canonicalStateHashes.canonicalStateHash,
          canonicalEntityHashes:
            commitments.canonicalStateHashes.canonicalEntityHashes,
        }
      : {}),
    runtimeInput: appliedRuntimeInput,
    ...(entityContextRefs.size > 0
      ? { entityContextRefs: new Map(entityContextRefs) }
      : {}),
    ...(runtimeMachineRoot
      ? { runtimeMachineRoot }
      : {}),
    runtimeOutputCount: runtimeOutputs.count,
    runtimeOutputsDigest: runtimeOutputs.digest,
    touchedEntities: touches.touchedEntities,
    touchedAccounts: touches.touchedAccounts,
    touchedBookEntities: touches.touchedBookEntities,
  };
};

const rawWalSync = String(process.env['XLN_STORAGE_WAL_SYNC'] ?? '').trim().toLowerCase();
const WAL_SYNC_ENABLED = !['0', 'false', 'off', 'no'].includes(rawWalSync);

/** Stage durations become op-counters so a load run can split save time. */
const countStorageStages = (
  family: 'planning' | 'prepare',
  marks: Record<string, number>,
  totalMs: number,
): Record<string, number> => {
  const stages = cumulativeMarksToDurations(marks, totalMs);
  if (OP_COUNTERS_ENABLED) {
    for (const [stage, ms] of Object.entries(stages)) countOp(`storage.${family}.${stage}`, 0, Math.round(ms * 1_000));
  }
  return stages;
};

const buildStorageFrameRecordPlan = (
  options: StorageFrameSaveOptions,
  prepared: PreparedStorageFrameSave,
  commitments: PreparedStorageCommitments,
  prevFrameHash: string,
  parentOutputIndex: RuntimeOutputIndex | null,
  mark: (label: string) => void = () => {},
) => {
  const touches = summarizeStorageFrameTouches(options, prepared);
  mark('frameEncode.touches');
  const outputPayloads = prepareRuntimeOutputRows(
    options.env.state.height,
    options.currentFrameOutputs ?? [],
    parentOutputIndex,
  );
  mark('frameEncode.outputPayloads');
  const entityContextPayloads = prepareEntityContextPayloadRows(
    options.env.state.height,
    options.entityContexts,
    options.inProcessInfraValidated === true,
  );
  mark('frameEncode.entityContexts');
  const runtimeMachineGraph = commitments.runtimeMachineGraph;
  mark('frameEncode.machineGraph');
  // Canonicalized once: the frame hash and the stored record both encode
  // this multi-megabyte input log, and a canonical tree skips the walk.
  const frameBase = canonicalizeBinaryPayload(buildStorageRuntimeFrame(
    options,
    prepared,
    commitments,
    prevFrameHash,
    touches,
    outputPayloads.commitment,
    entityContextPayloads.refs,
    runtimeMachineGraph?.root,
  ), { omitSymbolKeys: true });
  mark('frameEncode.frameBase');
  // The hash and the row pack the same canonical input log; project it once.
  const { frameRecord, frameBuffer } = withSharedBinaryProjection(() => {
    const record = {
      ...frameBase,
      frameHash: computeStorageFrameHash(frameBase),
    } satisfies RuntimeFrame;
    mark('frameEncode.frameHash');
    // frameBase is already a canonical (marked) tree; the row is decoded back
    // into a record and its hash is computed above, never over these bytes.
    return { frameRecord: record, frameBuffer: encodeBufferAsIs(record) };
  });
  const frameKey = keyFrame(options.env.state.height);
  const frameRows = prepareBoundedStorageValueRows(frameKey, frameBuffer);
  mark('frameEncode.frameBuffer');
  const authoritativeBaseBytes =
    boundedStorageRowsBytes(frameRows) +
    boundedStorageRowsBytes(outputPayloads.rows) +
    boundedStorageRowsBytes(entityContextPayloads.rows) +
    (runtimeMachineGraph?.fullRowsBytes ?? boundedStorageRowsBytes(runtimeMachineGraph?.rows ?? [])) +
    (runtimeMachineGraph?.dels ?? []).reduce((total, key) => total + key.byteLength, 0);
  return {
    record: frameRecord,
    frameKey,
    frameHash: frameRecord.frameHash,
    authoritativeIdentity: {
      frameHash: frameRecord.frameHash,
      postStateHash: frameRecord.postStateHash,
      runtimeInput: frameRecord.runtimeInput,
    } satisfies StorageAuthoritativeFrameIdentity,
    frameBuffer,
    frameRows,
    outputPayloadRows: outputPayloads.rows,
    outputIndex: outputPayloads.index,
    entityContextPayloadRows: entityContextPayloads.rows,
    runtimeMachineGraphRows: runtimeMachineGraph?.rows ?? [],
    runtimeMachineGraphDels: runtimeMachineGraph?.dels ?? [],
    runtimeMachineGraphUnchangedBytes: runtimeMachineGraph?.unchangedRowsBytes ?? 0,
    frameLogs: touches.frameLogs,
    touchedEntities: touches.touchedEntities,
    touchedAccounts: touches.touchedAccounts,
    touchedBookEntities: touches.touchedBookEntities,
    highSignalEvents: touches.frameLogs
      .map(entry => typeof entry?.message === 'string' ? entry.message : '')
      .filter(message => [
        'HtlcReceived',
        'HtlcFinalized',
        'HtlcFailed',
        'JEventReceived',
        'JBatchQueued',
      ].includes(message)),
    authoritativeBaseBytes,
  };
};

type RuntimeFramePlan = ReturnType<typeof buildStorageFrameRecordPlan>;

/** Deletes go first, so a row that is both removed and rewritten stays. */
const queueRows = (
  batch: ReturnType<RuntimeDbLike['batch']>,
  dels: readonly Buffer[],
  puts: readonly Readonly<{ key: Buffer; value: Buffer }>[],
): void => {
  for (const key of dels) batch.del(key);
  for (const row of puts) batch.put(row.key, row.value);
};

const buildStorageCommitBatches = async (
  options: StorageFrameSaveOptions,
  prepared: PreparedStorageFrameSave,
  commitments: PreparedStorageCommitments,
  pendingNodes: Awaited<ReturnType<typeof preparePathKeyedAuxiliaryPlan>>,
  frame: RuntimeFramePlan,
) => {
  const walBatch = prepared.walDb.batch();
  queueRows(walBatch, commitments.staleReplicaMetaKeys, []);
  queueRows(walBatch, pendingNodes.dels, pendingNodes.puts);
  queueRows(walBatch, [], frame.frameRows);
  queueRows(walBatch, [], frame.outputPayloadRows);
  queueRows(walBatch, [], frame.entityContextPayloadRows);
  // The synced WAL DB also owns the latest materialized direct state graph.
  // Mirroring the exact graph mutations here prevents a crash between the
  // authoritative commit and the disposable current-cache write from losing
  // Patricia pages that cannot be reconstructed from header-only documents.
  if (prepared.shouldMaterialize) {
    const graph = commitments.liveStateGraph;
    if (!graph) throw new Error('STORAGE_MATERIALIZED_GRAPH_MISSING');
    queueRows(walBatch, graph.dels, graph.puts);
    queueRows(walBatch, commitments.bookGraphWrites.dels, commitments.bookGraphWrites.puts);
  }
  // Recovery metadata shares the authoritative batch with frame and HEAD.
  queueRows(walBatch, [], commitments.replicaMetaEntries);

  const currentBatch = prepared.db.batch();
  queueRows(currentBatch, pendingNodes.dels, pendingNodes.puts);
  const graph = commitments.liveStateGraph;
  if (graph) queueRows(currentBatch, graph.dels, graph.puts);
  queueRows(currentBatch, commitments.bookGraphWrites.dels, commitments.bookGraphWrites.puts);

  const committedFrameBytes = frame.authoritativeBaseBytes;
  // Permanent checkpoint paths overwrite earlier values. Retention measures bytes
  // present after this batch; epochReplayBytes measures the whole checkpoint.
  // On a fresh store with no prior materialized height, no old graph rows exist.
  let retainedFrameBytes = committedFrameBytes - frame.runtimeMachineGraphUnchangedBytes;
  const graphKeys =
    prepared.head.latestMaterializedHeight === 0
      ? []
      : [...frame.runtimeMachineGraphDels, ...frame.runtimeMachineGraphRows.map(row => row.key)];
  const priorGraphValues = graphKeys.length > 0 ? await readRawMany(prepared.walDb, graphKeys) : [];
  const delCount = frame.runtimeMachineGraphDels.length;
  for (let i = 0; i < delCount; i += 1) {
    const key = frame.runtimeMachineGraphDels[i];
    if (!key) continue;
    const previous = priorGraphValues[i] ?? null;
    retainedFrameBytes -= key.byteLength;
    if (previous) retainedFrameBytes -= key.byteLength + previous.byteLength;
    walBatch.del(key);
  }
  // A row that already holds these bytes in the same database is not written
  // again. The two byte counts still include it: they decide when to rotate.
  for (let i = 0; i < frame.runtimeMachineGraphRows.length; i += 1) {
    const row = frame.runtimeMachineGraphRows[i];
    if (!row) continue;
    const previous = priorGraphValues[delCount + i] ?? null;
    if (previous) retainedFrameBytes -= row.key.byteLength + previous.byteLength;
    if (!previous || !buffersEqual(previous, row.value)) walBatch.put(row.key, row.value);
  }
  const nextHead: StorageHead = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    latestHeight: options.env.state.height,
    latestMaterializedHeight: prepared.shouldMaterialize
      ? options.env.state.height
      : prepared.head.latestMaterializedHeight,
    latestSnapshotHeight: prepared.head.latestSnapshotHeight,
    snapshotPeriodFrames: prepared.config.snapshotPeriodFrames,
    retainSnapshots: prepared.config.retainSnapshots,
    epochMaxBytes: prepared.config.epochMaxBytes,
    accountMerkleRadix: prepared.config.accountMerkleRadix,
    epochReplayBytes: prepared.head.epochReplayBytes + committedFrameBytes,
    retainedWalBytes: prepared.head.retainedWalBytes + retainedFrameBytes,
  };
  const encodedHead = encodeBuffer(nextHead);
  walBatch.put(KEY_HEAD, encodedHead);
  currentBatch.put(KEY_HEAD, encodedHead);
  options.onPersistenceProgress?.('commit-plan-built');
  return {
    walBatch,
    currentBatch,
    nextHead,
  };
};

type StorageCommitBatches = Awaited<ReturnType<typeof buildStorageCommitBatches>>;

const scheduleDisposableActivityView = (
  options: StorageFrameSaveOptions,
  frame: RuntimeFramePlan,
): void => {
  // Pass only compact metadata (never full multi-MB frame.record/runtimeInput)
  // so lag behind WAL commits cannot pin gigabytes in queued closures (P0-4).
  const frameRef = {
    height: frame.record.height,
    timestamp: frame.record.timestamp,
    ...(frame.record.frameHash === undefined ? {} : { frameHash: frame.record.frameHash }),
  };
  const events = frame.frameLogs;
  const height = frameRef.height;
  const recordFailure = (message: string): void => {
    options.env.infrastructure ??= {};
    const failure = options.env.infrastructure.runtimeActivityViewFailure;
    if (!failure || failure.height <= height) {
      options.env.infrastructure.runtimeActivityViewFailure = { height, message };
    }
  };
  void appendRuntimeActivityViewFrame(options.env, frameRef, events).then(outcome => {
    if (outcome === 'gap' || outcome === 'dropped') {
      const alreadyBehind = options.env.infrastructure?.runtimeActivityViewFailure !== undefined;
      recordFailure(
        outcome === 'dropped'
          ? `RUNTIME_ACTIVITY_VIEW_DROPPED:height=${height}`
          : `RUNTIME_ACTIVITY_VIEW_GAP:height=${height}`,
      );
      if (!alreadyBehind) {
        storageLog.info(outcome === 'dropped' ? 'activity_view.queue_saturated' : 'activity_view.behind_wal', { height });
      }
      return;
    }
    const failure = options.env.infrastructure?.runtimeActivityViewFailure;
    if (failure && failure.height <= height) {
      delete options.env.infrastructure?.runtimeActivityViewFailure;
    }
  }).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    recordFailure(message);
    storageLog.warn('activity_view.write_failed', { height, error: message });
  });
};

// Load-test user Runtimes may trade durability for I/O (XLN_STORAGE_WAL_SYNC=0);
// a Hub keeps the fsync.
const writeAuthoritativeWalBatch = (batches: StorageCommitBatches): Promise<void> =>
  writeBatch(batches.walBatch, { sync: WAL_SYNC_ENABLED });

const commitStorageFrame = async (
  options: StorageFrameSaveOptions,
  walDb: RuntimeDbLike,
  prepared: PreparedStorageFrameSave,
  commitments: PreparedStorageCommitments,
  frame: RuntimeFramePlan,
  auxiliaryRootsFingerprint: string | undefined,
  batches: StorageCommitBatches,
  writeStartedAt: number,
  prepareMarks: Record<string, number>,
) => {
  const prepareStartedAt = options.getPerfMs();
  const prepareMs = prepareStartedAt - writeStartedAt;
  const prepareStages = countStorageStages('prepare', prepareMarks, prepareMs);
  options.onPersistenceProgress?.('authoritative-write-start');
  // This synced WAL batch is the only frame commit point. Everything before it
  // is discardable planning; everything after it must recover forward.
  try {
    await writeAuthoritativeWalBatch(batches);
  } catch (error) {
    // An ambiguous write failure may have persisted part or all of the batch;
    // drop the in-memory diff caches so the next save scans the actual DB.
    clearRuntimeDbWriteCache(walDb);
    throw error;
  }
  rememberLastWrittenFrame(walDb, {
    height: options.env.state.height,
    hash: frame.frameHash,
    outputIndex: frame.outputIndex,
  });
  commitments.runtimeMachineGraph?.commitCache?.();
  if (prepared.shouldMaterialize && auxiliaryRootsFingerprint !== undefined) {
    options.env.infrastructure ??= {};
    options.env.infrastructure.storageAuxiliaryRootsState = {
      walDb,
      fingerprint: auxiliaryRootsFingerprint,
    };
  }
  const authoritativeWriteMs = options.getPerfMs() - prepareStartedAt;
  options.onPersistenceProgress?.('authoritative-write-done');
  await options.onPersistenceBoundary?.('after-authoritative-commit');
  scheduleDisposableActivityView(options, frame);

  const currentWriteStartedAt = options.getPerfMs();
  options.onPersistenceProgress?.('current-cache-write-start');
  let currentCacheWriteMs = 0;
  await writeBatch(batches.currentBatch, { sync: false }).then(() => {
    currentCacheWriteMs = options.getPerfMs() - currentWriteStartedAt;
  });
  if (prepared.shouldMaterialize) {
    const caches = options.env.infrastructure ??= {};
    const { bookGraphWrites, liveStateGraph } = commitments;
    applyCacheDelta(caches.storagePersistedBooks ??= new Map(), bookGraphWrites.cacheDels, bookGraphWrites.cachePuts);
    if (liveStateGraph) {
      const { accountCacheDels, accountCachePuts, entityCacheDels, entityCachePuts } = liveStateGraph;
      applyCacheDelta(caches.storagePersistedAccounts ??= new Map(), accountCacheDels, accountCachePuts);
      applyCacheDelta(caches.storagePersistedEntities ??= new Map(), entityCacheDels, entityCachePuts);
    }
  }
  options.onPersistenceProgress?.('current-cache-write-done');
  await options.onPersistenceBoundary?.('after-current-cache-commit');
  if (prepared.checkpointedLineagePlan) {
    applyCertifiedEntityHeadPlan(
      options.env,
      prepared.checkpointedLineagePlan,
    );
  }
  const state = prepared.state;
  state.currentStorageOverlayMarks = new Map();
  if (prepared.shouldMaterialize) {
    state.pendingCertifiedBoardNodes = new Map();
  }
  if (prepared.checkpointedLineagePlan) {
    state.storageReplicaMetaKeys = new Set(commitments.liveReplicaMetaKeys);
  }
  const postCommitMs =
    options.getPerfMs() - currentWriteStartedAt - currentCacheWriteMs;
  return {
    prepareMs,
    prepareStages,
    authoritativeWriteMs,
    currentCacheWriteMs,
    postCommitMs,
    writeMs: options.getPerfMs() - writeStartedAt,
  };
};

type CommittedStorageFrame = Awaited<ReturnType<typeof commitStorageFrame>>;

const finishStorageFrameSave = (
  options: StorageFrameSaveOptions,
  prepared: PreparedStorageFrameSave,
  frame: RuntimeFramePlan,
  committed: CommittedStorageFrame,
  snapshot: StorageSnapshotLifecycleResult,
): StorageFrameSaveResult => {
  if (prepared.shouldMaterialize) {
    options.env.persistenceLastMaterializedHeight = options.env.state.height;
  }
  const persistencePerfMs: StoragePersistencePerf = {
    open: prepared.openMs,
    openStages: prepared.openStages,
    openDecision: prepared.openDecision,
    planning: prepared.planningMs,
    planningStages: prepared.planningStages,
    prepare: committed.prepareMs,
    prepareStages: committed.prepareStages,
    authoritativeWrite: committed.authoritativeWriteMs,
    walSync: WAL_SYNC_ENABLED,
    currentCacheWrite: committed.currentCacheWriteMs,
    postCommit: committed.postCommitMs,
    snapshot: snapshot.snapshotMs,
    total: options.getPerfMs() - prepared.openStartedAt,
  };
  if (prepared.overlayStats) {
    const formatStages = (stages: Record<string, number>) =>
      Object.fromEntries(Object.entries(stages).map(([stage, duration]) => [stage, options.formatPerfMs(duration)]));
    storageLog.info('persist.frame', {
      runtimeId: String(options.env.runtimeId || '').slice(0, 12),
      frame: options.env.state.height,
      puts: prepared.overlayStats.puts,
      dels: prepared.overlayStats.dels,
      frameBytes: frame.frameBuffer.byteLength,
      snapshotBytes: snapshot.snapshotBytes,
      retainedWalBytes: snapshot.retainedWalBytes,
      entities: prepared.frameTouched.touchedEntities.size,
      accounts: prepared.frameTouched.touchedAccounts.size,
      books: prepared.frameTouched.touchedBookEntities.size,
      materialized: prepared.shouldMaterialize,
      overlayRecords: prepared.overlayStats.puts,
      highSignals: frame.highSignalEvents,
      snapDocs: snapshot.snapshotDocs,
      epochRotated: snapshot.epochRotated,
      epochDbRotated: snapshot.epochDbRotated,
      perfMs: {
        open: options.formatPerfMs(persistencePerfMs.open),
        planning: options.formatPerfMs(persistencePerfMs.planning),
        planningStages: formatStages(persistencePerfMs.planningStages),
        prepare: options.formatPerfMs(persistencePerfMs.prepare),
        prepareStages: formatStages(persistencePerfMs.prepareStages),
        authoritativeWrite: options.formatPerfMs(
          persistencePerfMs.authoritativeWrite,
        ),
        currentCacheWrite: options.formatPerfMs(
          persistencePerfMs.currentCacheWrite,
        ),
        postCommit: options.formatPerfMs(persistencePerfMs.postCommit),
        write: options.formatPerfMs(committed.writeMs),
        snap: options.formatPerfMs(persistencePerfMs.snapshot),
        total: options.formatPerfMs(persistencePerfMs.total),
      },
    });
  }
  return {
    materialized: prepared.shouldMaterialize,
    materializedOverlayKeys: prepared.shouldMaterialize
      ? prepared.overlayRecords.map(storageOverlayRecordKey)
      : [],
    latestSnapshotHeight: snapshot.latestSnapshotHeight,
    retainedWalBytes: snapshot.retainedWalBytes,
    snapshotCreated: snapshot.snapshotDocs > 0,
    snapshotBytes: snapshot.snapshotBytes,
    walPrunedBytes: snapshot.prunedBytes,
    epochRotated: snapshot.epochRotated,
    epochDbRotated: snapshot.epochDbRotated,
    persistencePerfMs,
  };
};

export const saveRuntimeFrameToStorage = async (
  options: StorageFrameSaveOptions,
): Promise<StorageFrameSaveResult> => {
  const prepared = await prepareStorageFrameSave(options);
  if ('skipped' in prepared) return prepared.skipped;
  const {
    config,
    db,
    walDb,
    head,
    snapshotDue,
    snapshotRequiredByBytes,
  } = prepared;

  const writeStartedAt = options.getPerfMs();
  const prepareMarks: Record<string, number> = {};
  const checkpointPrepare = (label: string): void => {
    prepareMarks[label] = options.getPerfMs() - writeStartedAt;
  };
  const appendPosition = await resolveStorageAppendPosition(
    options,
    walDb,
    head,
  );
  if ('staleWriterStopped' in appendPosition) {
    return {
      materialized: false,
      materializedOverlayKeys: [],
      staleWriterStopped: true,
    };
  }
  const { prevFrameHash } = appendPosition;
  options.onPersistenceProgress?.('wal-head-read');
  checkpointPrepare('walHeadRead');
  const pendingNodes = await preparePathKeyedAuxiliaryPlan(
    options.env,
    walDb,
    prepared.shouldMaterialize,
    prepared.replicaLookup,
  );
  checkpointPrepare('pendingNodes');

  const commitments = await prepareStorageStateCommitments(
    options,
    prepared,
    checkpointPrepare,
  );
  const framePlan = buildStorageFrameRecordPlan(
    options,
    prepared,
    commitments,
    prevFrameHash,
    await resolveParentOutputIndex(walDb, options.env.state.height, prevFrameHash),
    // Sub-stage marks split `frameEncode`; keep the default stage shape stable.
    FRAME_ENCODE_SUBSTAGE_PROFILE ? checkpointPrepare : undefined,
  );
  options.onAuthoritativeFramePrepared?.(framePlan.authoritativeIdentity);
  options.onPersistenceProgress?.('frame-encoded');
  checkpointPrepare('frameEncode');
  const batches = await buildStorageCommitBatches(
    options,
    prepared,
    commitments,
    pendingNodes,
    framePlan,
  );
  checkpointPrepare('batchPlan');
  const committed = await commitStorageFrame(
    options,
    walDb,
    prepared,
    commitments,
    framePlan,
    pendingNodes.auxiliaryRootsFingerprint,
    batches,
    writeStartedAt,
    prepareMarks,
  );
  const snapshot = await runStorageSnapshotLifecycle(
    options,
    db,
    walDb,
    config,
    head,
    batches.nextHead,
    snapshotDue,
    snapshotRequiredByBytes,
  );
  return finishStorageFrameSave(
    options,
    prepared,
    framePlan,
    committed,
    snapshot,
  );
};
import { Buffer } from '../../support/platform-crypto';
