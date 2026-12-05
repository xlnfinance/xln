import type { RuntimeStorageApiDeps } from './runtime-storage-deps';
import { createRuntimeStorageCommitApi } from './commit/commit';
import { createPersistedStorageReadApi } from './read/persisted-read';
import { loadPersistedRuntime } from './recovery/load';
import { createRuntimeReplayLoader } from './recovery/journal/replay';
import { createRuntimeChainVerifier } from './recovery/verify';
import { borrowOpenRuntimeWalDb } from './runtime-dbs';

export type { RuntimeStorageApiDeps } from './runtime-storage-deps';

export { notifyRuntimeSyncAfterCommit } from '../../runtime/frame/notifications';

export const createRuntimeStorageApi = (deps: RuntimeStorageApiDeps) => {
  const commitApi = createRuntimeStorageCommitApi(deps);

  const persistedReadApi = createPersistedStorageReadApi(deps);
  const {
    resolvePersistedLatestHeight,
    resolvePersistedCheckpointHeights,
    readPersistedStorageFrameRecord,
    readPersistedStorageFramePayloads,
    listPersistedEntityIdsAtHeight,
  } = persistedReadApi;

  const loadEnvFromStorage = async (
    runtimeId?: string | null,
    runtimeSeed?: string | null,
    targetHeightOverride?: number,
    options: import('./recovery/journal/replay').ReplayOptions = {},
  ) => {
    const env = persistedReadApi.createPersistedStorageEnv(runtimeId, runtimeSeed);
    let returningEnv = false;
    try {
      if (options.borrowRuntimeWalFrom) {
        await borrowOpenRuntimeWalDb(options.borrowRuntimeWalFrom, env, deps);
      }
      const restored = await loadPersistedRuntime(deps, persistedReadApi, env, targetHeightOverride, options);
      returningEnv = restored !== null;
      return restored;
    } finally {
      if (!returningEnv) {
        await deps.closeRuntimeDb(env);
        await deps.closeInfraDb(env);
      }
    }
  };

  const verifyRuntimeChain = createRuntimeChainVerifier(deps, persistedReadApi, loadEnvFromStorage);
  const loadEnvFromStorageByReplay = createRuntimeReplayLoader(deps, persistedReadApi, (env, height) =>
    loadPersistedRuntime(deps, persistedReadApi, env, height),
  );

  return {
    ...commitApi,
    readPersistedStorageFrameRecord,
    readPersistedStorageFramePayloads,
    listPersistedEntityIdsAtHeight,
    verifyRuntimeChain,
    resolvePersistedLatestHeight,
    resolvePersistedCheckpointHeights,
    loadEnvFromStorageByReplay,
  };
};
