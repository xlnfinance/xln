import { runtimeIsBrowser } from '../../support/process/runtime-process';
import { ensureRuntimeInfrastructure } from '../../runtime/envelope/replica-envelope';
import type { RuntimeReplica } from '../../runtime/types';
import type { RuntimeStorageApiDeps } from './runtime-storage-deps';
import { createRuntimeStorageCommitApi } from './commit/commit';
import { createPersistedStorageReadApi } from './read/persisted-read';
import { loadPersistedRuntime } from './recovery/load';
import { createRuntimeReplayLoader } from './recovery/journal/replay';
import { createRuntimeChainVerifier } from './recovery/verify';
import { borrowOpenRuntimeWalDb } from './runtime-dbs';

export type { RuntimeStorageApiDeps } from './runtime-storage-deps';

type RuntimeSyncChannel = NonNullable<NonNullable<RuntimeReplica['infrastructure']>['runtimeSyncChannel']>;

export type RuntimeSyncNotificationOptions = {
  enabled?: boolean;
  createChannel?: (name: string) => RuntimeSyncChannel;
};

/**
 * Broadcast is an operational effect after the WAL commit, never part of it.
 * A broken browser channel is visible in Runtime state but cannot turn a
 * durable financial frame into an apparent rollback.
 */
export const notifyRuntimeSyncAfterCommit = (
  env: RuntimeReplica,
  options: RuntimeSyncNotificationOptions = {},
): Error | null => {
  const enabled = options.enabled ?? runtimeIsBrowser;
  if (!enabled || !env.runtimeId) return null;
  const state = ensureRuntimeInfrastructure(env);
  try {
    const createChannel =
      options.createChannel ??
      ((name: string): RuntimeSyncChannel => new BroadcastChannel(name));
    state.runtimeSyncChannel ??= createChannel('xln-runtime-sync');
    state.runtimeSyncChannel.postMessage({ runtimeId: env.runtimeId, height: env.state.height });
    delete state.runtimeSyncNotificationFailure;
    return null;
  } catch (cause) {
    const notificationError = new Error(`RUNTIME_SYNC_NOTIFICATION_FAILED:height=${env.state.height}`, { cause });
    let reportedError: Error = notificationError;
    try {
      state.runtimeSyncChannel?.close();
    } catch (closeCause) {
      reportedError = new AggregateError(
        [notificationError, closeCause],
        `RUNTIME_SYNC_NOTIFICATION_AND_CLOSE_FAILED:height=${env.state.height}`,
      );
    }
    state.runtimeSyncChannel = null;
    state.runtimeSyncNotificationFailure = { height: env.state.height, message: reportedError.message };
    return reportedError;
  }
};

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
