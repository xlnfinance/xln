import { runtimeIsBrowser } from '../../../support/process/runtime-process';
import { normalizeRuntimeId } from '../../network/p2p/auth/runtime-id';
import type { EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  findStorageLatestSnapshotAtOrBelow,
  listStorageReplicaMetas,
  listStorageSnapshotEntityIds,
  listStorageSnapshotHeights,
  listStorageSnapshotReplicaMetas,
  readStorageFrameRecord,
  readStorageFramePayloads,
  readStorageHead,
} from '..';
import { normalizeDbNamespace } from '../runtime-dbs';
import { readRawOrNull } from '../database/level';
import {
  findArchivedWalEpochForHeight,
  listArchivedWalEpochs,
  withArchivedWalEpochDb,
} from '../database/epoch-archive';
import { keyFrame, keySnapshotManifest } from '../keys';
import type { RuntimeStorageApiDeps } from '../runtime-storage-deps';
import type { RuntimeDbLike, RuntimeFrame, StorageHead } from '../types';
import { requireStorageDbOpen } from '../commit/availability';

type PersistedStorage = Readonly<{ db: RuntimeDbLike; head: StorageHead }>;

/** Entities in the last snapshot at or below the height, plus those touched since. */
const listEntityIdsAtHeight = async ({ db, head }: PersistedStorage, targetHeight: number): Promise<string[]> => {
  const entityIds = new Set<string>();
  const snapshotHeight = await findStorageLatestSnapshotAtOrBelow(
    db,
    targetHeight,
  );
  if (snapshotHeight > 0) {
    const ids = await listStorageSnapshotEntityIds(
      db,
      snapshotHeight,
    );
    for (const entityId of ids) entityIds.add(entityId);
  }
  const replayStartHeight = Math.max(1, snapshotHeight + 1);
  const replayEndHeight = Math.min(targetHeight, head.latestHeight);
  for (
    let height = replayStartHeight;
    height <= replayEndHeight;
    height += 1
  ) {
    const frame = await readStorageFrameRecord(db, height);
    for (const entityId of frame?.touchedEntities ?? []) {
      const normalized = String(entityId || '').toLowerCase();
      if (normalized) entityIds.add(normalized);
    }
    for (const account of frame?.touchedAccounts ?? []) {
      const entityId = String(account?.entityId || '').toLowerCase();
      if (entityId) entityIds.add(entityId);
      // The counterparty may be remote and have no Entity core document in
      // this Runtime. Graph projection creates that endpoint separately.
    }
    for (const entry of frame?.canonicalEntityHashes ?? []) {
      const entityId = String(entry?.entityId || '').toLowerCase();
      if (entityId) entityIds.add(entityId);
    }
  }
  return Array.from(entityIds).sort();
};

export const createPersistedStorageReadApi = (deps: RuntimeStorageApiDeps) => {
  const createPersistedStorageEnv = (
    runtimeId?: string | null,
    runtimeSeed?: string | null,
  ): RuntimeReplica => {
    // A browser wallet warmed its own signers before boot; warming the default
    // 20 here re-derived 19 HD keys on every unlock. Other processes keep the
    // default prewarm.
    const env = runtimeIsBrowser
      ? deps.createEmptyEnv(runtimeSeed ?? null, 1)
      : deps.createEmptyEnv(runtimeSeed ?? null);
    const normalizedRuntimeId = normalizeRuntimeId(
      runtimeId ?? env.runtimeId ?? null,
    );
    if (normalizedRuntimeId) {
      env.runtimeId = normalizedRuntimeId;
      env.dbNamespace = normalizeDbNamespace(normalizedRuntimeId);
    }
    return env;
  };

  /** The WAL and its head, or null before the first committed frame. */
  const openPersistedStorage = async (env: RuntimeReplica): Promise<PersistedStorage | null> => {
    await requireStorageDbOpen(() => deps.tryOpenRuntimeWalDb(env), 'runtime-wal:read');
    const db = deps.getRuntimeWalDb(env);
    const head = await readStorageHead(db);
    return head && head.latestHeight > 0 ? { db, head } : null;
  };

  const restoreOverlayFromFrameLog = async (
    env: RuntimeReplica,
    targetHeight: number,
  ): Promise<void> => {
    const persisted = await openPersistedStorage(env);
    const targetFrame = persisted && targetHeight <= persisted.head.latestHeight
      ? await readStorageFrameRecord(persisted.db, targetHeight)
      : null;
    if (targetFrame?.materializedState !== false) {
      env.overlay = new Map();
      return;
    }
    // Replay of the exact Runtime inputs rebuilds the same in-memory dirty
    // map. Loading a second persisted overlay/diff is both redundant and a
    // consensus hazard because it can disagree with the reducer result.
    if (!(env.overlay instanceof Map)) {
      throw new Error(`STORAGE_REPLAY_OVERLAY_MISSING:${targetHeight}`);
    }
  };

  const resolvePersistedLatestHeight = async (env: RuntimeReplica): Promise<number> =>
    (await openPersistedStorage(env))?.head.latestHeight ?? 0;

  const resolvePersistedCheckpointHeights = async (env: RuntimeReplica): Promise<number[]> => {
    const persisted = await openPersistedStorage(env);
    if (!persisted) return [];
    const { db, head } = persisted;
    const heights = new Set<number>(
      (await listStorageSnapshotHeights(db)).filter(height => height <= head.latestSnapshotHeight),
    );
    for (const epoch of await listArchivedWalEpochs(env)) {
      const archived = await withArchivedWalEpochDb(epoch.path, async epochDb => {
        const epochHead = await readStorageHead(epochDb);
        if (!epochHead) return [];
        return (await listStorageSnapshotHeights(epochDb))
          .filter(height => height <= epochHead.latestSnapshotHeight);
      });
      for (const height of archived) heights.add(height);
    }
    return Array.from(heights).sort((left, right) => left - right);
  };

  const readPersistedStorageFrameRecord = async (env: RuntimeReplica, height: number): Promise<RuntimeFrame | null> => {
    const targetHeight = Number.isFinite(height) ? Math.floor(height) : 0;
    if (targetHeight <= 0) return null;
    const persisted = await openPersistedStorage(env);
    if (!persisted || targetHeight > persisted.head.latestHeight) return null;
    const live = await readStorageFrameRecord(persisted.db, targetHeight);
    if (live) return live;
    const epoch = await findArchivedWalEpochForHeight(env, targetHeight);
    if (!epoch) return null;
    return withArchivedWalEpochDb(epoch.path, epochDb => readStorageFrameRecord(epochDb, targetHeight));
  };

  const readPersistedStorageFramePayloads = async (
    env: RuntimeReplica,
    frame: RuntimeFrame,
    options?: { includeRuntimeMachine?: false },
  ): Promise<Awaited<ReturnType<typeof readStorageFramePayloads>>> => {
    const persisted = await openPersistedStorage(env);
    if (!persisted || frame.height > persisted.head.latestHeight) {
      throw new Error(`STORAGE_FRAME_PAYLOAD_SOURCE_MISSING:${frame.height}`);
    }
    const { db, head } = persisted;
    const inLive = (await readRawOrNull(db, keyFrame(frame.height))) !== null;
    if (inLive) {
      // A snapshot above the head's snapshot height was never published.
      const published = frame.height === head.latestMaterializedHeight || frame.height <= head.latestSnapshotHeight;
      return readStorageFramePayloads(db, frame, published ? options : { includeRuntimeMachine: false });
    }
    const epoch = await findArchivedWalEpochForHeight(env, frame.height);
    if (!epoch) {
      throw new Error(`STORAGE_FRAME_PAYLOAD_SOURCE_MISSING:${frame.height}`);
    }
    return withArchivedWalEpochDb(epoch.path, async epochDb => {
      const epochHead = await readStorageHead(epochDb);
      const published = Boolean(
        epochHead &&
        (frame.height === epochHead.latestMaterializedHeight || frame.height <= epochHead.latestSnapshotHeight),
      );
      return readStorageFramePayloads(epochDb, frame, published ? options : { includeRuntimeMachine: false });
    });
  };

  const readPersistedStorageReplicaMetas = async (
    env: RuntimeReplica,
    entityId: string,
    sharedState?: EntityState,
  ): Promise<Awaited<ReturnType<typeof listStorageReplicaMetas>>> => {
    const normalizedEntityId = String(entityId || '').toLowerCase();
    if (!normalizedEntityId) return [];
    await requireStorageDbOpen(
      () => deps.tryOpenRuntimeWalDb(env),
      'runtime-wal:replica-metadata',
    );
    return listStorageReplicaMetas(
      deps.getRuntimeWalDb(env),
      normalizedEntityId,
      sharedState,
    );
  };

  const readPersistedStorageSnapshotReplicaMetas = async (
    env: RuntimeReplica,
    snapshotHeight: number,
    entityId: string,
    sharedState: EntityState,
  ): Promise<Awaited<ReturnType<typeof listStorageSnapshotReplicaMetas>>> => {
    const normalizedEntityId = String(entityId || '').toLowerCase();
    if (!normalizedEntityId || snapshotHeight <= 0) return [];
    await requireStorageDbOpen(
      () => deps.tryOpenRuntimeWalDb(env),
      'runtime-wal:snapshot-replica-metadata',
    );
    const liveDb = deps.getRuntimeWalDb(env);
    if ((await readRawOrNull(liveDb, keySnapshotManifest(snapshotHeight))) !== null) {
      return listStorageSnapshotReplicaMetas(liveDb, snapshotHeight, normalizedEntityId, sharedState);
    }
    const epoch = await findArchivedWalEpochForHeight(env, snapshotHeight);
    if (!epoch) return [];
    return withArchivedWalEpochDb(epoch.path, epochDb =>
      listStorageSnapshotReplicaMetas(epochDb, snapshotHeight, normalizedEntityId, sharedState),
    );
  };

  const resolvePersistedSnapshotHeight = async (
    env: RuntimeReplica,
    targetHeight: number,
  ): Promise<number> => {
    const persisted = await openPersistedStorage(env);
    if (!persisted || targetHeight > persisted.head.latestHeight) return 0;
    const liveHeight = await findStorageLatestSnapshotAtOrBelow(persisted.db, targetHeight);
    if (liveHeight > 0) return liveHeight;
    const epochs = await listArchivedWalEpochs(env);
    let best = 0;
    for (const epoch of epochs) {
      if (epoch.startHeight > targetHeight) continue;
      const candidate = await withArchivedWalEpochDb(epoch.path, epochDb =>
        findStorageLatestSnapshotAtOrBelow(epochDb, targetHeight),
      );
      if (candidate > best) best = candidate;
    }
    return best;
  };

  const listPersistedEntityIdsAtHeight = async (env: RuntimeReplica, targetHeight: number): Promise<string[]> => {
    const persisted = await openPersistedStorage(env);
    if (!persisted) return [];
    const liveSnap = await findStorageLatestSnapshotAtOrBelow(persisted.db, targetHeight);
    if (liveSnap > 0) return listEntityIdsAtHeight(persisted, targetHeight);
    const archivedSnap = await resolvePersistedSnapshotHeight(env, targetHeight);
    if (archivedSnap <= 0) return listEntityIdsAtHeight(persisted, targetHeight);
    const entityIds = new Set<string>();
    const epoch = await findArchivedWalEpochForHeight(env, archivedSnap);
    if (epoch) {
      const ids = await withArchivedWalEpochDb(epoch.path, epochDb =>
        listStorageSnapshotEntityIds(epochDb, archivedSnap),
      );
      for (const id of ids) entityIds.add(id);
    }
    const replayEndHeight = Math.min(targetHeight, persisted.head.latestHeight);
    for (let height = Math.max(1, archivedSnap + 1); height <= replayEndHeight; height += 1) {
      const frame = await readPersistedStorageFrameRecord(env, height);
      for (const entityId of frame?.touchedEntities ?? []) {
        const normalized = String(entityId || '').toLowerCase();
        if (normalized) entityIds.add(normalized);
      }
      for (const account of frame?.touchedAccounts ?? []) {
        const entityId = String(account?.entityId || '').toLowerCase();
        if (entityId) entityIds.add(entityId);
      }
      for (const entry of frame?.canonicalEntityHashes ?? []) {
        const entityId = String(entry?.entityId || '').toLowerCase();
        if (entityId) entityIds.add(entityId);
      }
    }
    return Array.from(entityIds).sort();
  };

  return {
    createPersistedStorageEnv,
    openPersistedStorage,
    restoreOverlayFromFrameLog,
    resolvePersistedLatestHeight,
    resolvePersistedCheckpointHeights,
    readPersistedStorageFrameRecord,
    readPersistedStorageFramePayloads,
    readPersistedStorageReplicaMetas,
    readPersistedStorageSnapshotReplicaMetas,
    resolvePersistedSnapshotHeight,
    listPersistedEntityIdsAtHeight,
  };
};

export type PersistedStorageReadApi = ReturnType<
  typeof createPersistedStorageReadApi
>;
