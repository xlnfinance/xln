import { createStructuredLogger } from '../../support/logger';
import { runtimeIsBrowser } from '../../support/process/runtime-process';
import type { RuntimeInput, RuntimeReplica } from '../types';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';

const runtimeLog = createStructuredLogger('runtime');

export const notifyRuntimeStateChanged = (env: RuntimeReplica): void => {
  const infrastructure = ensureRuntimeInfrastructure(env);
  /*
   * A Runtime mutates H+1 in place while the writer lock excludes readers.
   * Transport lifecycle changes can request a notification during that window,
   * but publishing then would expose bytes that do not exist in WAL yet. The
   * committed-effects phase emits one notification after publication, so the
   * correct behavior here is to coalesce early requests into that durable
   * notice—not invoke observers and catch their expected rejection.
   */
  if (infrastructure.stateMutationInFlight) return;
  const callbacks = infrastructure.envChangeCallbacks;
  if (!callbacks || callbacks.size === 0) return;
  for (const callback of callbacks) {
    try {
      callback(env);
    } catch (error) {
      runtimeLog.warn('env_change.callback_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
};

export const notifyRuntimeFrameCommitted = (
  env: RuntimeReplica,
  runtimeInput: RuntimeInput,
): void => {
  const callbacks = ensureRuntimeInfrastructure(env).runtimeFrameCommitCallbacks;
  if (!callbacks || callbacks.size === 0) return;
  const frame = { height: env.state.height, runtimeInput };
  for (const callback of callbacks) {
    try {
      callback(frame);
    } catch (error) {
      runtimeLog.warn('frame_commit.callback_failed', {
        error: error instanceof Error ? error.message : String(error),
        height: env.state.height,
      });
    }
  }
};

type RuntimeSyncChannel = NonNullable<NonNullable<RuntimeReplica['infrastructure']>['runtimeSyncChannel']>;

type RuntimeSyncNotificationOptions = {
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
