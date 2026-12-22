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
    return (await listStorageSnapshotHeights(db)).filter(height => height <= head.latestSnapshotHeight);
  };

  const readPersistedStorageFrameRecord = async (env: RuntimeReplica, height: number): Promise<RuntimeFrame | null> => {
    const targetHeight = Number.isFinite(height) ? Math.floor(height) : 0;
    if (targetHeight <= 0) return null;
    const persisted = await openPersistedStorage(env);
    if (!persisted || targetHeight > persisted.head.latestHeight) return null;
    return readStorageFrameRecord(persisted.db, targetHeight);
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
    // A snapshot above the head's snapshot height was never published.
    const published = frame.height === head.latestMaterializedHeight || frame.height <= head.latestSnapshotHeight;
    return readStorageFramePayloads(db, frame, published ? options : { includeRuntimeMachine: false });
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
    return listStorageSnapshotReplicaMetas(
      deps.getRuntimeWalDb(env),
      snapshotHeight,
      normalizedEntityId,
      sharedState,
    );
  };

  const resolvePersistedSnapshotHeight = async (
    env: RuntimeReplica,
    targetHeight: number,
  ): Promise<number> => {
    const persisted = await openPersistedStorage(env);
    if (!persisted || targetHeight > persisted.head.latestHeight) return 0;
    return findStorageLatestSnapshotAtOrBelow(persisted.db, targetHeight);
  };

  const listPersistedEntityIdsAtHeight = async (env: RuntimeReplica, targetHeight: number): Promise<string[]> => {
    const persisted = await openPersistedStorage(env);
    return persisted ? listEntityIdsAtHeight(persisted, targetHeight) : [];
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
