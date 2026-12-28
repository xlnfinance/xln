import type { RuntimeReplica } from '../types.ts';
import type { EntityReplica } from '../../entity/types';
import { inferRuntimeLifecyclePhase } from '../replica/lifecycle.ts';
import { requestRuntimeLoopWake } from '../mempool/input-queue.ts';
import { getRemainingRuntimeFrameDelayMs } from './loop-work.ts';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope.ts';
import { pendingRuntimeFrame } from '../frame/lifecycle/writer-lock.ts';
import { hasQueuedOrPendingAccountWork } from '../../entity/consensus/account/work-index';
import { needsRemoteBoardSeats } from '../delivery/topology/board-seat';
import { ACCOUNT_WORK_PENDING, ACCOUNT_WORK_QUEUED } from '../../entity/account/account-work-flags';
import { sleep } from '../../support/boundary-guards';

export type RuntimeDrainDeps = {
  processRuntime(env: RuntimeReplica): Promise<unknown>;
  hasRuntimeWork(env: RuntimeReplica): boolean;
};

export const waitForPromiseBeforeTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const waitForProcessingCycle = async (env: RuntimeReplica, remaining: number): Promise<void> => {
  const processing = pendingRuntimeFrame(env.infrastructure);
  if (!processing) return;
  await Promise.race([
    processing.then(
      () => undefined,
      () => undefined,
    ),
    sleep(Math.min(remaining, 250)),
  ]);
};

export type RuntimeDrainOptions = {
  allowPersistencePaused?: boolean;
  /**
   * Durable node shutdown. A stopping node refuses inbound input, so the
   * answer to a signed Account frame cannot arrive any more, and waiting for it
   * would end every stop of a busy Hub without a checkpoint. The frame is in the
   * Runtime WAL; after the restart it is sent again and answered like after a
   * crash. A wallet lock keeps its transport open and never sets this. Only a
   * wallet that is about to go on from a newer copy of itself does: a Hub that is
   * further than this device never answers its frames.
   */
  parkPeerFrames?: boolean;
};

/** Work that this node can still finish alone: an Account without a frame in flight. */
const hasLocalAccountWork = ({ state: { accounts } }: EntityReplica): boolean => {
  for (const flag of [ACCOUNT_WORK_QUEUED, ACCOUNT_WORK_PENDING] as const) {
    for (const counterpartyId of accounts.workKeys(flag)) {
      if (!accounts.get(counterpartyId)?.pendingFrame) return true;
    }
  }
  return false;
};

const hasRuntimeDrainBlocker = (env: RuntimeReplica, options: RuntimeDrainOptions): boolean => {
  // A proposal awaiting its peer has no local wake work, but is not drained.
  // Otherwise the quiet window can expire before the ACK arrives and a wallet
  // lock closes the only transport carrying that accepted financial work.
  for (const replica of env.state.eReplicas.values()) {
    // Only another device can finish the work of such a board. It is in the WAL and goes to
    // that device again whenever both are online, so a wallet may lock without waiting for it.
    if (needsRemoteBoardSeats(env, replica)) continue;
    if (replica.mempool.length > 0 || replica.proposal || replica.lockedFrame) return true;
    if (options.parkPeerFrames ? hasLocalAccountWork(replica) : hasQueuedOrPendingAccountWork(replica.state)) return true;
  }
  const state = env.infrastructure;
  return Boolean(
    (state?.inFlightEntityInputs ?? 0) > 0 ||
    state?.stateMutationInFlight,
  );
};

const drainInactiveRuntime = async (
  env: RuntimeReplica,
  remaining: number,
  deps: RuntimeDrainDeps,
): Promise<boolean> => {
  const state = ensureRuntimeInfrastructure(env);
  if (state.persistencePaused) throw new Error('RUNTIME_WORK_DRAIN_PERSISTENCE_PAUSED');
  if (inferRuntimeLifecyclePhase(state) === 'halted') throw new Error('RUNTIME_WORK_DRAIN_HALTED');
  if (state.loopPromise || pendingRuntimeFrame(state)) return false;
  const delayMs = getRemainingRuntimeFrameDelayMs(env);
  if (delayMs > 0) {
    await sleep(Math.min(remaining, delayMs, 25));
  } else {
    await deps.processRuntime(env);
  }
  return true;
};

export const waitForRuntimeWorkDrained = async (
  env: RuntimeReplica,
  deps: RuntimeDrainDeps,
  timeoutMs = 10_000,
  quietMs = 250,
  options: RuntimeDrainOptions = {},
): Promise<boolean> => {
  const startedAt = Date.now();
  let idleSince: number | null = null;
  requestRuntimeLoopWake(env);
  while (true) {
    const now = Date.now();
    const remaining = timeoutMs - (now - startedAt);
    if (remaining <= 0) return false;
    await waitForProcessingCycle(env, remaining);
    const hasDrainableWork = deps.hasRuntimeWork(env);
    const hasWork =
      hasDrainableWork ||
      hasRuntimeDrainBlocker(env, options) ||
      Boolean(pendingRuntimeFrame(env.infrastructure));
    if (!hasWork) {
      idleSince ??= Date.now();
      const quietFor = Date.now() - idleSince;
      if (quietFor >= quietMs) return true;
      await sleep(Math.min(25, quietMs - quietFor));
      continue;
    }
    idleSince = null;
    if (
      hasDrainableWork &&
      !options.allowPersistencePaused &&
      await drainInactiveRuntime(env, remaining, deps)
    ) {
      continue;
    }
    if (
      hasDrainableWork &&
      options.allowPersistencePaused &&
      !env.infrastructure?.loopPromise &&
      !pendingRuntimeFrame(env.infrastructure)
    ) {
      await deps.processRuntime(env);
      continue;
    }
    requestRuntimeLoopWake(env);
    await sleep(10);
  }
};
