import { assertTypeScriptAccountExecution } from '../config/account-execution';
import { createStructuredLogger } from '../../support/logger';
import type { TrustedJurisdictionRpcBinding } from './j-adapter-restore';
import type { RuntimeReplica } from '../types';

const runtimeLog = createStructuredLogger('runtime');

export type RuntimeLoadOptions = {
  fromSnapshotHeight?: number;
  trustedJurisdictionRpcBindings?: readonly TrustedJurisdictionRpcBinding[];
};

export type RuntimeLiveRestoreDeps = {
  loadByReplay(
    runtimeId?: string | null,
    runtimeSeed?: string | null,
    fromSnapshotHeight?: number,
    options?: Record<string, never>,
  ): Promise<{ env: RuntimeReplica; checkpointHeight: number } | null>;
  rehydrate(
    env: RuntimeReplica,
    trustedJurisdictionRpcBindings?: readonly TrustedJurisdictionRpcBinding[],
  ): Promise<void>;
  registerCommittedSingleSignerWallets(env: RuntimeReplica): void;
};

export const loadLiveRuntimeFromDB = async (
  deps: RuntimeLiveRestoreDeps,
  runtimeId?: string | null,
  runtimeSeed?: string | null,
  options?: RuntimeLoadOptions,
): Promise<RuntimeReplica | null> => {
  assertTypeScriptAccountExecution();
  try {
    const snapshotHeight = Number.isFinite(options?.fromSnapshotHeight)
      ? Math.floor(Number(options?.fromSnapshotHeight))
      : undefined;
    const replayStartedAt = performance.now();
    const restored = await deps.loadByReplay(runtimeId, runtimeSeed, snapshotHeight, {});
    const replayDurationMs = performance.now() - replayStartedAt;
    if (!restored) return null;
    const { env, checkpointHeight } = restored;
    runtimeLog.info('recovery.replay_complete', {
      runtimeId: env.runtimeId,
      checkpointHeight,
      height: env.state.height,
      replayedFrameCount: env.state.height - checkpointHeight,
      replayDurationMs,
    });

    await deps.rehydrate(env, options?.trustedJurisdictionRpcBindings);
    deps.registerCommittedSingleSignerWallets(env);
    // Keep the WAL-proven flat outbox. Runtime republishes it through the same
    // writer when recipients become ready; no separate recovery queue exists.
    return env;
  } catch (error) {
    const message = error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error);
    runtimeLog.error('load_env_from_db.failed', { error: message });
    throw error;
  }
};
