import { getHostedWalletBindings } from '../../../../runtime/j-submit/evm/hosted-wallet-binding';
import { drainStartupWatchers } from '../../../runtime-adapter/session/watcher-startup';
import { processRuntime } from '../../../../runtime';
import { setRuntimeDeliveryReady } from '../../../../runtime/envelope/p2p-lifecycle';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import { registerRuntimePublishedCallback } from '../../../../runtime/loop/loop-environment';
import { getRuntimeCommandReadiness } from '../../../../runtime/replica/lifecycle';
import type { RuntimeReplica } from '../../../../runtime/types';

const requireHostedCatchup = (env: RuntimeReplica): void => {
  const { reason } = getRuntimeCommandReadiness(env);
  if (reason !== 'j-catchup') throw new Error(`HOSTED_STARTUP_CATCHUP_UNAVAILABLE:${reason}`);
};

export const completeHostedWalletStartup = async (env: RuntimeReplica, wallet: string): Promise<void> => {
  const keys = await withRuntimeCommittedRead(env, () => {
    requireHostedCatchup(env);
    return new Set(getHostedWalletBindings(env, wallet).map(({ replica }) => `${replica.entityId}:${replica.signerId}`));
  });
  const stop = new AbortController();
  const unsubscribe = registerRuntimePublishedCallback(env, notice => {
    if (notice.lifecyclePhase !== 'running') {
      stop.abort(new Error(`HOSTED_STARTUP_RUNTIME_STOPPED:${notice.lifecyclePhase}`));
    }
  });
  try {
    if (keys.size === 0 && env.infrastructure?.supervisedObservation) throw new Error('HOSTED_STARTUP_BINDINGS_MISSING');
    if (keys.size > 0) await drainStartupWatchers(env, processRuntime, stop.signal, keys);
    stop.signal.throwIfAborted();
    await withRuntimeCommittedRead(env, () => {
      requireHostedCatchup(env);
      setRuntimeDeliveryReady(env, true);
    });
  } finally {
    unsubscribe();
  }
};
