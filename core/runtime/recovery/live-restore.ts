import { assertTypeScriptAccountExecution } from '../config/account-execution';
import { createStructuredLogger } from '../../support/logger';
import type { TrustedJurisdictionRpcBinding } from './j-adapter-restore';
import type { RuntimeReplica } from '../types';
import type { ReplayOptions } from '../../node/storage/recovery/journal/replay';

const runtimeLog = createStructuredLogger('runtime');

export type RuntimeLoadOptions = {
  fromSnapshotHeight?: number;
  trustedJurisdictionRpcBindings?: readonly TrustedJurisdictionRpcBinding[];
  tolerateUnreachableJurisdictions?: boolean;
  prepareLocalSigners?: ReplayOptions['prepareLocalSigners'];
};

export type RuntimeLiveRestoreDeps = {
  loadByReplay(
    runtimeId?: string | null,
    runtimeSeed?: string | null,
    fromSnapshotHeight?: number,
    options?: ReplayOptions,
  ): Promise<{ env: RuntimeReplica } | null>;
  rehydrate(
    env: RuntimeReplica,
    trustedJurisdictionRpcBindings?: readonly TrustedJurisdictionRpcBinding[],
    tolerateUnreachableJurisdictions?: boolean,
  ): Promise<void>;
  failAfterCleanup(env: RuntimeReplica, error: unknown): Promise<never>;
};

export const loadLiveRuntimeFromDB = async (
  deps: RuntimeLiveRestoreDeps,
  runtimeId?: string | null,
  runtimeSeed?: string | null,
  options?: RuntimeLoadOptions,
): Promise<RuntimeReplica | null> => {
  assertTypeScriptAccountExecution();
  let env: RuntimeReplica | null = null;
  try {
    const snapshotHeight = Number.isFinite(options?.fromSnapshotHeight)
      ? Math.floor(Number(options?.fromSnapshotHeight))
      : undefined;
    const restored = await deps.loadByReplay(runtimeId, runtimeSeed, snapshotHeight, {
      ...(options?.prepareLocalSigners ? { prepareLocalSigners: options.prepareLocalSigners } : {}),
    });
    env = restored?.env ?? null;
    if (!env) return null;

    await deps.rehydrate(env, options?.trustedJurisdictionRpcBindings, options?.tolerateUnreachableJurisdictions);
    // Keep the WAL-proven flat outbox. Runtime republishes it through the same
    // writer when recipients become ready; no separate recovery queue exists.
    return env;
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    runtimeLog.error('load_env_from_db.failed', { error: message });
    // Replay closes its own handles on failure. After it returns we own them
    // until a fully initialized Runtime can be handed to the caller.
    if (env) return deps.failAfterCleanup(env, error);
    throw error;
  }
};
