import type { RuntimeReplica } from '../types.ts';
import { getPerfMs, getWallClockMs } from '../../support/time.ts';
import { inferRuntimeLifecyclePhase, transitionRuntimeLifecycle } from '../replica/lifecycle.ts';
import { requireRuntimeMempool } from '../mempool/input-queue.ts';
import {
  waitForRuntimeLoopWake,
  waitForRuntimeLoopWakeOrTimeout,
} from './loop-envelope.ts';
import {
  generateHookPings,
  hasOnlySwapOffers,
  getRemainingRuntimeFrameDelayMs,
  getRuntimeFramePeriodMs,
  isJCatchupFenced,
} from './loop-work.ts';
import { yieldRuntimeIoTurn } from '../replica/platform.ts';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope.ts';
import { deleteScheduledWakeIndex, rebuildScheduledWakeIndex } from '../mempool/scheduled-wake.ts';
import { getNextOpeningResendAt, resendDueOpenings } from '../mempool/opening-resend.ts';
import {
  startJurisdictionWatchers,
  stopJurisdictionWatchers,
  stopJurisdictionWatchersAndWait,
} from './loop-watchers.ts';
import {
  waitForPromiseBeforeTimeout,
  waitForRuntimeWorkDrained,
  type RuntimeDrainOptions,
} from './loop-drain.ts';
import { emitRuntimeLoopError, reportFatalLoopError } from './loop-failure.ts';
import { setRuntimeDeliveryReady } from '../envelope/p2p-lifecycle.ts';

type RuntimeLifecycleState = NonNullable<RuntimeReplica['infrastructure']>;

export type RuntimeLoopConfig = {
  tickDelayMs?: number;
  /** Optional wait for more order placements before starting an offer-only frame.
   * Zero by default. Enqueue times and the original FIFO stay untouched. */
  offerBatchMs?: number;
  maxEntityInputsPerFrame?: number;
  maxEntityTxsPerFrame?: number;
  onFatal?: (payload: {
    code: string;
    message: string;
    height: number;
    timestamp: number;
  }) => void | Promise<void>;
};

export type RuntimeLoopLifecycleDeps = {
  processRuntime(env: RuntimeReplica): Promise<unknown>;
  waitForRuntimeProcessingIdle(env: RuntimeReplica, timeoutMs: number): Promise<boolean>;
  hasRuntimeWork(env: RuntimeReplica): boolean;
  getNextWallClockWakeTimestamp(env: RuntimeReplica): number | null;
};

type LoopControl = {
  running: boolean;
  promise: Promise<void> | null;
  cancelDelay?: () => void;
};

// New work never shortens the configured cadence. Only stop can cancel this timer.
const waitForFrameDelay = (control: LoopControl, delayMs: number): Promise<void> =>
  new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      delete control.cancelDelay;
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    control.cancelDelay = finish;
  });

const setPositiveFrameCap = (
  state: RuntimeLifecycleState,
  key: 'maxEntityInputsPerFrame' | 'maxEntityTxsPerFrame',
  value: number | undefined,
): void => {
  if (value === undefined) return;
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed > 0) {
    state[key] = Math.floor(parsed);
  } else {
    delete state[key];
  }
};

const configureFrameCaps = (state: RuntimeLifecycleState, config?: RuntimeLoopConfig): void => {
  setPositiveFrameCap(state, 'maxEntityInputsPerFrame', config?.maxEntityInputsPerFrame);
  setPositiveFrameCap(state, 'maxEntityTxsPerFrame', config?.maxEntityTxsPerFrame);
};

/** A timer stands still while the computer sleeps, so a long wait is cut into short ones that read the clock again. */
const WALL_CLOCK_RECHECK_MS = 5_000;

const waitForNextRuntimeWork = async (
  env: RuntimeReplica,
  tickDelayMs: number,
  deps: RuntimeLoopLifecycleDeps,
  control: LoopControl,
): Promise<void> => {
  if (deps.hasRuntimeWork(env)) {
    const remainingDelayMs = getRemainingRuntimeFrameDelayMs(env);
    if (remainingDelayMs > 0) await waitForFrameDelay(control, remainingDelayMs);
    else if (getRuntimeFramePeriodMs(env) === 0 && tickDelayMs > 0) await waitForFrameDelay(control, tickDelayMs);
    return;
  }
  const hookDueAt = deps.getNextWallClockWakeTimestamp(env);
  const openingDueAt = getNextOpeningResendAt(env);
  const nextDueAt = hookDueAt !== null && openingDueAt !== null ? Math.min(hookDueAt, openingDueAt) : hookDueAt ?? openingDueAt;
  // A closed j-catchup fence holds due hooks; opening it wakes the loop.
  if (nextDueAt === null || isJCatchupFenced(env)) {
    await waitForRuntimeLoopWake(env);
    return;
  }
  const waitResult = await waitForRuntimeLoopWakeOrTimeout(
    env,
    Math.min(Math.max(0, nextDueAt - getWallClockMs()), WALL_CLOCK_RECHECK_MS),
  );
  // The next turn of the loop sends a due opening again.
  if (!control.running || waitResult !== 'timeout' || hookDueAt === null || getWallClockMs() < hookDueAt) return;
  // A timer observes overdue work now; its historical deadline remains wake
  // metadata. Reusing the deadline as ingress time replays every missed retry
  // after downtime and can starve a dispute whose real timeout has passed.
  const observedAt = getWallClockMs();
  const mempool = requireRuntimeMempool(env);
  mempool.queuedAt =
    mempool.queuedAt === undefined ? observedAt : Math.max(mempool.queuedAt, observedAt);
  generateHookPings(env, observedAt, observedAt);
};

// Wait outside the frame writer. A wake may add another order, but it may
// never move the oldest order's deadline forward or delay a peer response.
const waitForOfferBatch = async (
  env: RuntimeReplica,
  deps: RuntimeLoopLifecycleDeps,
  control: LoopControl,
  windowMs: number,
): Promise<void> => {
  const clock = env.infrastructure?.offerBatchClock;
  if (!clock || clock.admitted === 0) return;
  const deadline = clock.firstEnqueuedAtMs + windowMs;
  // A restored prefix adds rows without new admissions, even when a caller
  // enqueues the same object twice. Never extend the wait for that prefix.
  while (
    control.running &&
    clock.admitted === requireRuntimeMempool(env).entityInputs.length &&
    hasOnlySwapOffers(env)
  ) {
    const nextWake = deps.getNextWallClockWakeTimestamp(env);
    const remaining = deadline - getPerfMs();
    const delay = nextWake === null ? remaining : Math.min(remaining, nextWake - getWallClockMs());
    if (delay <= 0) return;
    await waitForRuntimeLoopWakeOrTimeout(env, Math.ceil(delay));
  }
};

const processAvailableRuntimeWork = async (
  env: RuntimeReplica,
  deps: RuntimeLoopLifecycleDeps,
  control: LoopControl,
  offerBatchMs: number,
): Promise<void> => {
  startJurisdictionWatchers(env);
  const resent = resendDueOpenings(env, () => control.running);
  if (resent) await resent;
  if (!control.running || !deps.hasRuntimeWork(env)) return;
  const remainingDelayMs = getRemainingRuntimeFrameDelayMs(env);
  if (remainingDelayMs > 0) {
    await waitForFrameDelay(control, remainingDelayMs);
    return;
  }
  if (offerBatchMs > 0) {
    await waitForOfferBatch(env, deps, control, offerBatchMs);
    if (!control.running || !deps.hasRuntimeWork(env)) return;
    if (env.infrastructure?.offerBatchClock) env.infrastructure.offerBatchClock.admitted = 0;
  }
  await deps.processRuntime(env);
  // Yielding prevents a zero-delay frame chain from starving transport ACKs.
  await yieldRuntimeIoTurn();
};

const finishRuntimeLoop = (
  env: RuntimeReplica,
  state: RuntimeLifecycleState,
  control: LoopControl,
  haltedMessage: string | null,
): void => {
  if (haltedMessage) emitRuntimeLoopError(env, 'RUNTIME_LOOP_HALTED', { message: haltedMessage });
  if (inferRuntimeLifecyclePhase(state) === 'running') {
    transitionRuntimeLifecycle(state, 'stopped');
  }
  state.stopLoop = null;
  if (state.loopPromise === control.promise) state.loopPromise = null;
  state.wakeLoop = null;
  state.wakeRequested = false;
  delete state.offerBatchClock;
};

const runRuntimeLoop = async (
  env: RuntimeReplica,
  state: RuntimeLifecycleState,
  config: RuntimeLoopConfig | undefined,
  control: LoopControl,
  deps: RuntimeLoopLifecycleDeps,
): Promise<void> => {
  const tickDelayMs = Math.max(0, Math.floor(Number(config?.tickDelayMs ?? 0)));
  const offerBatchMs = config?.offerBatchMs ?? 0;
  let haltedMessage: string | null = null;
  try {
    while (control.running) {
      try {
        await processAvailableRuntimeWork(env, deps, control, offerBatchMs);
        // Inside the try: a throw while waiting is a reported halt, not a
        // loop that silently reads "stopped" behind an unobserved rejection.
        if (control.running) await waitForNextRuntimeWork(env, tickDelayMs, deps, control);
      } catch (error) {
        haltedMessage = await reportFatalLoopError(env, config, error);
        control.running = false;
      }
    }
  } finally {
    finishRuntimeLoop(env, state, control, haltedMessage);
  }
};

const startRuntimeLoopWithDeps = (
  env: RuntimeReplica,
  config: RuntimeLoopConfig | undefined,
  deps: RuntimeLoopLifecycleDeps,
): (() => void) => {
  if (env.scenarioMode) return () => {};
  const windowMs = config?.offerBatchMs ?? 0;
  if (!Number.isSafeInteger(windowMs) || windowMs < 0 || windowMs > 1_000) {
    throw new Error('RUNTIME_OFFER_BATCH_MS_INVALID');
  }
  const state = ensureRuntimeInfrastructure(env);
  configureFrameCaps(state, config);
  const phase = inferRuntimeLifecyclePhase(state);
  if (phase === 'halted' || phase === 'running') return state.stopLoop ?? (() => {});
  if (phase === 'quiescing' && state.persistenceQuiescing) return state.stopLoop ?? (() => {});

  const control: LoopControl = { running: true, promise: null };
  if (windowMs > 0) state.offerBatchClock = { admitted: 0, firstEnqueuedAtMs: 0 };
  transitionRuntimeLifecycle(state, 'running');
  // Every start (durable resume, checkpoint rollback, plain resume) passes
  // here: inbound entity input whose release a persistence pause stopped after the
  // j-catchup fence opened is released now, before delivery reopens.
  if (state.entityInputsReady !== false && state.fencedInboundEntityInputs) {
    setRuntimeDeliveryReady(env, true, state.silentJurisdictions);
  }
  rebuildScheduledWakeIndex(env);
  delete state.openingResends;
  startJurisdictionWatchers(env);
  control.promise = runRuntimeLoop(env, state, config, control, deps);
  state.loopPromise = control.promise;
  void control.promise;
  state.stopLoop = () => {
    control.running = false;
    control.cancelDelay?.();
    // Release an existing wait even after halt has closed admission to new work.
    state.wakeLoop?.();
  };
  return state.stopLoop;
};

const stopRuntimeLoopAndWaitWithDeps = async (
  env: RuntimeReplica,
  timeoutMs: number,
  deps: RuntimeLoopLifecycleDeps,
): Promise<boolean> => {
  const state = env.infrastructure;
  if (state && inferRuntimeLifecyclePhase(state) !== 'halted') {
    transitionRuntimeLifecycle(state, 'quiescing');
  }
  state?.stopLoop?.();
  const startedAt = Date.now();
  if (state?.loopPromise) {
    const loopDone = await waitForPromiseBeforeTimeout(state.loopPromise, timeoutMs);
    if (!loopDone) return false;
  }
  return deps.waitForRuntimeProcessingIdle(
    env,
    Math.max(0, timeoutMs - (Date.now() - startedAt)),
  );
};

const resumeRuntimeLoopWithDeps = (
  env: RuntimeReplica,
  config: RuntimeLoopConfig | undefined,
  deps: RuntimeLoopLifecycleDeps,
): (() => void) => {
  const state = ensureRuntimeInfrastructure(env);
  const phase = inferRuntimeLifecyclePhase(state);
  if (phase === 'halted') throw new Error('RUNTIME_RESUME_HALTED');
  if (phase === 'running') return state.stopLoop ?? (() => {});
  if (phase === 'quiescing') {
    if (state.loopPromise || state.processingPromise || state.queuedFrameWriters) {
      throw new Error('RUNTIME_RESUME_BEFORE_QUIESCE_DRAINED');
    }
    transitionRuntimeLifecycle(state, 'stopped');
  }
  return startRuntimeLoopWithDeps(env, config, deps);
};

const resumeAfterPersistenceQuiesce = (
  env: RuntimeReplica,
  config: RuntimeLoopConfig | undefined,
  deps: RuntimeLoopLifecycleDeps,
): (() => void) => {
  const state = ensureRuntimeInfrastructure(env);
  const phase = inferRuntimeLifecyclePhase(state);
  if (phase === 'halted') throw new Error('RUNTIME_RESUME_HALTED');
  if (phase === 'running' && (state.persistencePaused || state.persistenceQuiescing)) {
    throw new Error('RUNTIME_DURABLE_RESUME_RUNNING_WITH_PERSISTENCE_FENCE');
  }
  if (phase === 'running') return state.stopLoop ?? (() => {});
  if (state.processingPromise || state.loopPromise || state.queuedFrameWriters) {
    throw new Error('RUNTIME_DURABLE_RESUME_BEFORE_QUIESCE_DRAINED');
  }
  state.persistencePaused = false;
  state.persistenceQuiescing = false;
  return resumeRuntimeLoopWithDeps(env, config, deps);
};

const detachRuntimeEnv = (env: RuntimeReplica): void => {
  const state = env.infrastructure;
  stopJurisdictionWatchers(env);
  state?.stopLoop?.();
  if (state) {
    try {
      state.runtimeSyncChannel?.close();
    } finally {
      state.runtimeSyncChannel = null;
    }
    state.lastP2PConfig = null;
    state.pendingP2PConfig = null;
    state.directEntityInputsDispatch = null;
    state.loopPromise = null;
    state.stopLoop = null;
    state.wakeLoop = null;
    state.wakeRequested = false;
    delete state.openingResends;
    if (inferRuntimeLifecyclePhase(state) !== 'halted') {
      transitionRuntimeLifecycle(state, 'stopped');
    }
  }
  deleteScheduledWakeIndex(env);
};

export const createRuntimeLifecycleApi = (deps: RuntimeLoopLifecycleDeps) => ({
  startRuntimeLoop: (env: RuntimeReplica, config?: RuntimeLoopConfig) =>
    startRuntimeLoopWithDeps(env, config, deps),
  stopRuntimeLoopAndWait: (env: RuntimeReplica, timeoutMs = 10_000) =>
    stopRuntimeLoopAndWaitWithDeps(env, timeoutMs, deps),
  resumeRuntimeLoop: (env: RuntimeReplica, config?: RuntimeLoopConfig) =>
    resumeRuntimeLoopWithDeps(env, config, deps),
  resumeRuntimeAfterPersistenceQuiesce: (env: RuntimeReplica, config?: RuntimeLoopConfig) =>
    resumeAfterPersistenceQuiesce(env, config, deps),
  waitForRuntimeWorkDrained: (
    env: RuntimeReplica,
    timeoutMs = 10_000,
    quietMs = 250,
    options: RuntimeDrainOptions = {},
  ) => waitForRuntimeWorkDrained(
    env,
    deps,
    timeoutMs,
    quietMs,
    options,
  ),
  startJurisdictionWatchers,
  stopJurisdictionWatchers,
  stopJurisdictionWatchersAndWait,
  detachRuntimeEnv,
});
