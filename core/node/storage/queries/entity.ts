import { toEntityId } from '../../../protocol/identity';
import { inspectStorage, readStorageHead, type StorageHead } from '..';
import {
  readMerkleExplorerNode,
  type MerkleExplorerNodeResponse,
  type ReadMerkleExplorerOptions,
} from '../read/merkle-explorer';
import { resolveRuntimeWalDbPath, resolveStorageDbPath } from '../runtime-dbs';
import { verifyStorageTailIntegrity } from '../read/verify';
import { verifyLiveStorageIntegrity } from '../read/integrity/live';
import { assertCertifiedJHistoryIntegrity } from '../../../jurisdiction/machine/local-history';
import { projectAccountDoc } from '../read/projections';

import type { EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { PersistenceQueryDeps } from './deps';
import type { StorageEntityViewPage } from '../read/read';
import { requireStorageDbOpen } from '../commit/availability';
import {
  findReplicaForEntityId,
  projectEntityViewPageFromReplica,
  type StorageEntityViewQuery,
} from './entity-view-page';

export type { StorageEntityViewQuery } from './entity-view-page';

const inspectRuntimeStorage = async (deps: PersistenceQueryDeps, env: RuntimeReplica) => {
  const current = await inspectStorage({
    env,
    tryOpenDb: targetEnv => deps.tryOpenStorageDb(targetEnv, 'current'),
    getRuntimeDb: targetEnv => deps.getStorageDb(targetEnv, 'current'),
  });
  const wal = await inspectStorage({
    env,
    tryOpenDb: deps.tryOpenRuntimeWalDb,
    getRuntimeDb: deps.getRuntimeWalDb,
  });
  if (!current && !wal) return null;

  const epochDbs = ([
    ['current', resolveStorageDbPath(env, 'current'), current],
    ['wal', resolveRuntimeWalDbPath(env), wal],
  ] as const).flatMap(([role, path, stats]) => stats ? [{
    role,
    path,
    latestHeight: stats.head?.latestHeight ?? 0,
    latestSnapshotHeight: stats.head?.latestSnapshotHeight ?? 0,
    frameCount: stats.frameCount,
    snapshotCount: stats.snapshotHeights.length,
    liveBytes: stats.liveBytes,
    walBytes: stats.walBytes,
    totalBytes: stats.totalBytes,
  }] : []);

  return {
    head: wal?.head ?? current?.head ?? null,
    frameCount: wal?.frameCount ?? 0,
    snapshotHeights: Array.from(new Set(wal?.snapshotHeights ?? [])).sort((left, right) => left - right),
    liveEntityCount: current?.liveEntityCount ?? 0,
    liveAccountCount: current?.liveAccountCount ?? 0,
    liveAccountFieldCount: current?.liveAccountFieldCount ?? 0,
    liveAccountFieldBytes: current?.liveAccountFieldBytes ?? 0,
    liveBookCount: current?.liveBookCount ?? 0,
    frameBytes: wal?.frameBytes ?? 0,
    boundedValueCount: wal?.boundedValueCount ?? 0,
    boundedValueBytes: wal?.boundedValueBytes ?? 0,
    snapshotBytes: wal?.snapshotBytes ?? 0,
    liveBytes: current?.liveBytes ?? 0,
    walBytes: wal?.walBytes ?? 0,
    totalBytes: (current?.liveBytes ?? 0) + (wal?.walBytes ?? 0),
    maxFrameBytes: wal?.maxFrameBytes ?? 0,
    maxPhysicalValueBytes: Math.max(current?.maxPhysicalValueBytes ?? 0, wal?.maxPhysicalValueBytes ?? 0),
    maxSnapshotBytes: wal?.maxSnapshotBytes ?? 0,
    epochDbs,
  };
};

export const createPersistenceEntityQueries = (deps: PersistenceQueryDeps) => {
  const getPersistedLatestHeight = (env: RuntimeReplica): Promise<number> => deps.resolvePersistedLatestHeight(env);

  const withReplayedEnv = async <T>(
    env: RuntimeReplica,
    reader: string,
    height: number | undefined,
    read: (restored: RuntimeReplica) => Promise<T | null>,
  ): Promise<T | null> => {
    return deps.withStorageConsistentRead(env, reader, async () => {
      // Opening the source handle is part of the borrow contract even when a
      // caller supplies an exact historical height. Historical inspection has
      // exactly one path: replay the authoritative Runtime input journal.
      const latestHeight = await deps.resolvePersistedLatestHeight(env);
      const restored = await deps.loadEnvFromStorageByReplay(env.runtimeId, env.runtimeSeed, height ?? latestHeight, {
        prunedTargetReturnsNull: true,
        borrowRuntimeWalFrom: env,
        readOnly: true,
      });
      if (!restored) return null;
      try {
        return await read(restored.env);
      } finally {
        await deps.closeRuntimeDb(restored.env);
      }
    });
  };

  const loadEntityStateFromStorageDb = (
    env: RuntimeReplica,
    entityId: string,
    height?: number,
  ): Promise<EntityState | null> =>
    withReplayedEnv(env, 'entity-state', height, async restored => {
      const replica = findReplicaForEntityId(restored.state.eReplicas.values(), entityId);
      if (!replica) return null;
      assertCertifiedJHistoryIntegrity(replica.state);
      return replica.state;
    });

  const loadEntityAccountDocFromStorageDb = (
    env: RuntimeReplica,
    entityId: string,
    counterpartyId: string,
    height?: number,
  ) =>
    withReplayedEnv(env, 'account-state', height, async restored => {
      const replica = findReplicaForEntityId(restored.state.eReplicas.values(), entityId);
      if (!replica) return null;
      const account = replica.state.accounts.get(toEntityId(counterpartyId));
      return account ? projectAccountDoc(account) : null;
    });

  const loadEntityViewPagesFromStorageDb = (
    env: RuntimeReplica,
    entityIds: readonly string[],
    height: number,
    query?: StorageEntityViewQuery,
  ) =>
    withReplayedEnv(env, 'entity-pages', height, async restored => {
      // All pages borrow one exact checkpoint/WAL reconstruction. Only the
      // projected DTOs escape; withReplayedEnv still closes the replay on error.
      const pages = new Map<string, StorageEntityViewPage>();
      for (const entityId of entityIds) {
        const replica = findReplicaForEntityId(restored.state.eReplicas.values(), entityId);
        if (!replica) continue;
        assertCertifiedJHistoryIntegrity(replica.state);
        pages.set(toEntityId(entityId), projectEntityViewPageFromReplica(replica, query));
      }
      return pages;
    });

  const loadEntityViewPageFromStorageDb = async (
    env: RuntimeReplica,
    entityId: string,
    height: number,
    query?: StorageEntityViewQuery,
  ): Promise<StorageEntityViewPage | null> => {
    const pages = await loadEntityViewPagesFromStorageDb(env, [entityId], height, query);
    return pages?.get(toEntityId(entityId)) ?? null;
  };

  const listPersistedCheckpointHeights = (env: RuntimeReplica): Promise<number[]> =>
    deps.resolvePersistedCheckpointHeights(env);

  const readPersistedStorageHead = async (env: RuntimeReplica): Promise<StorageHead | null> => {
    await requireStorageDbOpen(() => deps.tryOpenRuntimeWalDb(env), 'runtime-wal:head');
    return readStorageHead(deps.getRuntimeWalDb(env));
  };

  const readPersistedMerkleNode = async (
    env: RuntimeReplica,
    options: ReadMerkleExplorerOptions = {},
  ): Promise<MerkleExplorerNodeResponse> => {
    await requireStorageDbOpen(() => deps.tryOpenRuntimeWalDb(env), 'runtime-wal:merkle-explorer');
    return deps.withStorageConsistentRead(env, 'merkle-explorer', () =>
      readMerkleExplorerNode(deps.getRuntimeWalDb(env), options),
    );
  };

  const verifyLiveRuntimeStorage = async (
    env: RuntimeReplica,
  ): Promise<{
    ok: true;
    runtimeId: string;
    latestHeight: number;
    checkedFrames: number;
  }> => {
    if (!(await deps.tryOpenRuntimeWalDb(env))) throw new Error('LIVE_RUNTIME_STORAGE_UNAVAILABLE');
    return deps.withStorageConsistentRead(env, 'live-verification', async () => {
      // An explicit operator verification also authenticates the whole live graph.
      await verifyLiveStorageIntegrity(deps.getRuntimeWalDb(env));
      const result = await verifyStorageTailIntegrity(deps.getRuntimeWalDb(env));
      return { ok: true, runtimeId: String(env.runtimeId || ''), ...result };
    });
  };

  return {
    getPersistedLatestHeight,
    loadEntityStateFromStorageDb,
    loadEntityAccountDocFromStorageDb,
    loadEntityViewPageFromStorageDb,
    loadEntityViewPagesFromStorageDb,
    inspectStorageDb: (env: RuntimeReplica) => inspectRuntimeStorage(deps, env),
    listPersistedCheckpointHeights,
    readPersistedStorageHead,
    readPersistedMerkleNode,
    verifyLiveRuntimeStorage,
  };
};
