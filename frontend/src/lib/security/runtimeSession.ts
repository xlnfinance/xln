import type { RuntimeReplica, XLNModule } from '@xln/core/node/api/public/runtime-module';
import { runtimeQuiesceWorkSummary } from '../stores/vault/vault-lifecycle-helpers';
import { RUNTIME_P2P_SHUTDOWN_TIMEOUT_MS } from '../stores/vault/vault-recovery';

/** `parkPeerFrames`: do not wait for a peer that has not answered a signed frame. The frame stays in the WAL. */
export type CloseOptions = { parkPeerFrames?: boolean };

/** `atRest` reads the drained state: nothing changes any more, and the databases are still open. */
export async function closeRuntimeSession<T>(
  env: RuntimeReplica, xln: XLNModule, atRest?: () => Promise<T>, options: CloseOptions = {},
): Promise<T | undefined> {
  await suspendRuntimeActivity(env, xln, options);
  try {
    return await atRest?.();
  } finally {
    if (typeof xln.closeRuntimeDb === 'function') {
      await xln.closeRuntimeDb(env);
    }
    if (typeof xln.closeInfraDb === 'function') {
      await xln.closeInfraDb(env);
    }
  }
}

export async function suspendRuntimeActivity(env: RuntimeReplica, xln: XLNModule, options: CloseOptions = {}): Promise<void> {
  const failures: string[] = [];

  // Stop new chain observations, but keep peer replies admissible while accepted
  // financial work drains. Fencing P2P here rejects the ACK for a payment that
  // was submitted immediately before lock and strands its bilateral proposal.
  const previousWatcherPause = env.infrastructure?.jurisdictionWatchersPaused;
  if (env.infrastructure) env.infrastructure.jurisdictionWatchersPaused = true;

  try {
    await xln.stopJurisdictionWatchersAndWait(env);
  } catch (error) {
    failures.push(`watchers:${error instanceof Error ? error.message : String(error)}`);
  }

  // The runtime and transport must both remain active for this drain. A halted
  // Runtime finishes nothing more: its last committed frame is already durable.
  if (!env.infrastructure?.halted) {
    try {
      const drained = await xln.waitForRuntimeWorkDrained(env, 30_000, 250, options);
      if (!drained) failures.push('runtime_work:drain_timeout');
    } catch (error) {
      failures.push(`runtime_work:${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (env.infrastructure) {
    env.infrastructure.persistenceQuiescing = true;
    if (previousWatcherPause === undefined) delete env.infrastructure.jurisdictionWatchersPaused;
    else env.infrastructure.jurisdictionWatchersPaused = previousWatcherPause;
    env.infrastructure.persistencePaused = true;
  }

  const idle = await xln.stopRuntimeLoopAndWait(env, 30_000);
  if (!idle) failures.push('runtime_loop:drain_timeout');

  // Keep transport alive until every accepted output has drained. Reliable
  // consensus lanes can emit their final delivery/receipt while the runtime
  // becomes idle; stopping P2P earlier strands that durable output locally.
  try {
    await xln.stopP2PAndWait(env, RUNTIME_P2P_SHUTDOWN_TIMEOUT_MS);
  } catch (error) {
    failures.push(`p2p:${error instanceof Error ? error.message : String(error)}`);
  }

  if (failures.length > 0) {
    // The work summary can hold hundreds of rows: it is evidence, never the message.
    throw new Error(`RUNTIME_QUIESCE_FAILED:${failures.join('|')}`, { cause: runtimeQuiesceWorkSummary(env) });
  }
}
