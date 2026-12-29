import { JURISDICTION } from '../../../../config/constants';
import type { RuntimeReplica } from '../../../../runtime/types';
import { UnfitRpcAnswerError } from '../../../../protocol/errors/j-adapter-failure';
import { isRuntimeMempoolCapacityError } from '../../../../runtime/mempool/input-queue';
import {
  nextWatcherPollWindow,
  nextWatcherRpcBackoffMs,
} from '../../watcher/observe/watcher-poll-policy';
import { isDebugEventEmitter } from '../../rpc-utils';
import { FinalizedHistoryConflict } from '../../watcher/observe/watcher-reconciliation';
import { haltProcessForFatalWatcherError, watcherErrorDetails, watcherErrorMessage } from '../rpc-boundary';
import { rpcLog } from '../../rpc-public';
import { getMinimumScannedSignerJHeight, getWatcherStartBlock } from '../../watcher';
import { requireWatcherJurisdictionReplica } from '../../watcher/observe/watcher-replica';
import { runWatcherPoll } from './rpc-watcher-poll';
import { nowMicros, recordPerfUs } from '../../../../support/diagnostics/perf-ring';
import { createWatchedErc20TokenReader } from '../../rpc-watcher-inputs';
import type {
  RpcWatcherControllerState,
  RpcWatcherMethods,
  RpcWatcherServices,
  RpcWatcherSession,
  RpcWatcherTrace,
} from './rpc-watcher-types';

// With the pauses of 1, 2, 4, 8 and 16 s between them, an answer has about 30 s to fit.
const MAX_UNFIT_POLLS = 6;

const emitWatcherDebug = (env: RuntimeReplica, payload: Record<string, unknown>): void => {
  const p2p = env.infrastructure?.p2p;
  if (!isDebugEventEmitter(p2p)) return;
  p2p.sendDebugEvent({
    level: 'info',
    code: 'J_WATCH_RPC',
    ...payload,
  });
};

export const resolveRpcWatcherPollMs = (configured: number | undefined): number => {
  if (configured === undefined) return JURISDICTION.J_WATCHER_POLL_INTERVAL_MS;
  if (!Number.isSafeInteger(configured) || configured <= 0) {
    throw new Error(`J_WATCHER_POLL_INTERVAL_INVALID:${String(configured)}`);
  }
  return configured;
};

/** How far every Entity here has read this chain; one imported late is behind the watcher's own cursor. */
const scannedThrough = (env: RuntimeReplica, services: RpcWatcherServices, context: string): number | null =>
  getMinimumScannedSignerJHeight(env, requireWatcherJurisdictionReplica(env, services.depositoryAddress, services.chainId, context));

const createWatcherSession = (
  env: RuntimeReplica,
  generation: number,
  services: RpcWatcherServices,
): RpcWatcherSession => {
  const startBlock = getWatcherStartBlock(env, services.depositoryAddress, services.chainId);
  const localScan = scannedThrough(env, services, 'session-start');
  let session: RpcWatcherSession;
  const readWatchedErc20Tokens = createWatchedErc20TokenReader(
    services.getDepository(),
    calls => services.sendAuthenticatedBatch(calls),
    payload => emitWatcherDebug(session.env, payload),
  );
  session = {
    env,
    generation,
    interval: null,
    manualPolling: env.scenarioMode === true,
    wakePending: false,
    advanced: false,
    confirmationDepth: services.resolveFinalityDepth(env.scenarioMode === true),
    pollMs: resolveRpcWatcherPollMs(services.watchPollMs),
    // Reuse the common authenticated suffix after restore; the first poll
    // audits its canonical anchor/frontier before applying or reporting it.
    lastSyncedBlock: Math.max(0, startBlock - 1, localScan ?? 0),
    scanProgress: { scannedThroughHeight: 0 },
    pendingHistoryRange: null,
    pendingHistoryWaitKey: '',
    pendingAnchor: null,
    pendingRewindReplicaKeys: [],
    lastAuthorityAuditKey: '',
    boardAnchorAudits: new Map(),
    reserveAnchorAudits: new Map(),
    actionNonceAudits: new Map(),
    debtAnchorAudits: new Map(),
    debtProvenanceAudits: new Set(),
    provenValues: new Map(),
    lastObservedHead: -1,
    readHead: { height: 0, movedAtMs: Date.now() },
    lastCanonicalAuditAtMs: 0,
    transientFailures: 0,
    unfitPolls: 0,
    lastTransientLogAtMs: 0,
    rpcCooldown: { backoffMs: 0, untilMs: 0, releaseWait: null },
    maxBlocksPerPoll: JURISDICTION.J_WATCHER_MAX_BLOCKS_PER_POLL,
    txCounter: { value: 0, _seenLogs: { set: new Set<string>(), order: [] } },
    readWatchedErc20Tokens,
  };
  return session;
};

const redactRpcUrl = (rawUrl?: string): string => {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '[redacted]';
  }
};

const buildFailurePayload = (
  services: RpcWatcherServices,
  session: RpcWatcherSession,
  trace: RpcWatcherTrace,
  message: string,
  error: unknown,
): Record<string, unknown> => ({
  event: 'j_watch_error',
  message,
  chainId: services.chainId,
  rpcUrl: redactRpcUrl(services.rpcUrl),
  step: trace.step,
  fromBlock: trace.fromBlock,
  toBlock: trace.toBlock,
  lastSyncedBlock: session.lastSyncedBlock,
  error: watcherErrorDetails(error),
});

const handleTransientFailure = (
  services: RpcWatcherServices,
  session: RpcWatcherSession,
  trace: RpcWatcherTrace,
  message: string,
  error: unknown,
): void => {
  session.transientFailures += 1;
  const now = Date.now();
  if (session.transientFailures !== 1 && session.transientFailures !== 3 && now - session.lastTransientLogAtMs < 10_000) return;
  session.lastTransientLogAtMs = now;
  emitWatcherDebug(session.env, {
    event: 'j_watch_transient_rpc_unavailable',
    message,
    chainId: services.chainId,
    rpcUrl: redactRpcUrl(services.rpcUrl),
    step: trace.step,
    fromBlock: trace.fromBlock,
    toBlock: trace.toBlock,
    lastSyncedBlock: session.lastSyncedBlock,
    consecutiveFailures: session.transientFailures,
    error: watcherErrorDetails(error),
  });
  if (session.transientFailures >= 3) {
    rpcLog.warn('watcher.poll_retrying', {
      ...buildFailurePayload(services, session, trace, message, error),
      consecutiveFailures: session.transientFailures,
    });
  }
};

const handlePollFailure = (
  state: RpcWatcherControllerState,
  services: RpcWatcherServices,
  session: RpcWatcherSession,
  trace: RpcWatcherTrace,
  error: unknown,
): void => {
  const message = watcherErrorMessage(error);
  if (state.session !== session || state.generation !== session.generation) {
    emitWatcherDebug(session.env, {
      event: 'j_watch_shutdown_poll_aborted',
      message,
      chainId: services.chainId,
      rpcUrl: redactRpcUrl(services.rpcUrl),
      step: trace.step,
      fromBlock: trace.fromBlock,
      toBlock: trace.toBlock,
      lastSyncedBlock: session.lastSyncedBlock,
    });
    return;
  }
  if (error instanceof UnfitRpcAnswerError) session.unfitPolls += 1;
  const transportUnavailable = error instanceof UnfitRpcAnswerError
    ? session.unfitPolls < MAX_UNFIT_POLLS
    : services.isTransientRpcUnavailable(error);
  if (isRuntimeMempoolCapacityError(error) || transportUnavailable) {
    // Bound both ingress and transport pressure with the same window. A
    // throttled 2048-block read otherwise retries its entire prefix forever;
    // no cursor advances until a complete authenticated window is admitted.
    // Halve the range actually read: halving a window wider than the backlog
    // re-reads the identical range and only compounds the cooldown.
    const attemptedBlocks =
      trace.fromBlock !== null && trace.toBlock !== null ? trace.toBlock - trace.fromBlock + 1 : Infinity;
    session.maxBlocksPerPoll = nextWatcherPollWindow(Math.min(session.maxBlocksPerPoll, attemptedBlocks), false);
    if (transportUnavailable) {
      session.rpcCooldown.backoffMs = nextWatcherRpcBackoffMs(session.rpcCooldown.backoffMs, false);
    }
    session.lastCanonicalAuditAtMs = 0;
    handleTransientFailure(services, session, trace, message, error);
    return;
  }
  const fatalPayload = buildFailurePayload(services, session, trace, message, error);
  emitWatcherDebug(session.env, fatalPayload);
  state.fatalError = error instanceof FinalizedHistoryConflict
    ? { message, finalizedHistoryConflictHeight: error.blockHeight, lastSyncedBlock: session.lastSyncedBlock }
    : { message, lastSyncedBlock: session.lastSyncedBlock };
  if (session.interval) clearTimeout(session.interval);
  session.interval = null;
  state.lastScanProgress = session.scanProgress;
  state.session = null;
  emitWatcherDebug(session.env, { ...fatalPayload, event: 'j_watch_fatal_halt' });
  rpcLog.error('watcher.fatal_exit', fatalPayload);
  state.halted.resolve();
  haltProcessForFatalWatcherError(fatalPayload);
};

const waitForRpcCooldown = (session: RpcWatcherSession): Promise<void> => {
  const delayMs = session.rpcCooldown.untilMs - performance.now();
  if (delayMs <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const release = (): void => {
      clearTimeout(timer);
      session.rpcCooldown.releaseWait = null;
      resolve();
    };
    const timer = setTimeout(release, delayMs);
    session.rpcCooldown.releaseWait = release;
  });
};

const pollOnce = (state: RpcWatcherControllerState, services: RpcWatcherServices): Promise<void> => {
  const session = state.session;
  // The loop gives a stopped watcher a session again. It must not come back to life through an explicit poll.
  if (!session || state.fatalError) return Promise.resolve();
  if (state.inFlight) return state.inFlight;
  const trace: RpcWatcherTrace = {
    step: 'start',
    fromBlock: null,
    toBlock: null,
  };
  const isCancelled = (): boolean => state.session !== session || state.generation !== session.generation;
  // The single flight includes this wait; explicit pollNow drains cannot
  // bypass transport pressure or start another read while a retry is sleeping.
  const poll = waitForRpcCooldown(session)
    .then(async () => {
      if (isCancelled()) return;
      session.wakePending = false;
      const before = session.lastSyncedBlock;
      const scannedBefore = scannedThrough(session.env, services, 'before-poll');
      const watchStartedUs = nowMicros();
      let admittedThrough: number | undefined;
      try {
        admittedThrough = await runWatcherPoll({
          session,
          services,
          trace,
          isCancelled,
          emitDebug: payload => emitWatcherDebug(session.env, payload),
        });
      } finally {
        recordPerfUs('jWatch', nowMicros() - watchStartedUs);
      }
      const height = session.scanProgress.scannedThroughHeight;
      if (height > session.readHead.height) session.readHead = { height, movedAtMs: Date.now() };
      if (isCancelled()) return;
      // A late import starts below the shared cursor. Its page may commit only between polls.
      const scannedAfter = scannedThrough(session.env, services, 'after-poll') ?? 0;
      session.advanced = session.lastSyncedBlock > before
        || Math.max(admittedThrough ?? 0, scannedAfter) > (scannedBefore ?? Infinity);
      // A late Entity can admit a page without moving the shared cursor. Count that
      // success once, even if the Runtime commits between polls. An idle poll earns no credit.
      if (admittedThrough !== undefined || session.lastSyncedBlock > before) {
        session.rpcCooldown.backoffMs = nextWatcherRpcBackoffMs(session.rpcCooldown.backoffMs, true);
      }
    })
    .catch(error => handlePollFailure(state, services, session, trace, error))
    .finally(() => {
      session.rpcCooldown.untilMs = performance.now() + session.rpcCooldown.backoffMs;
      state.inFlight = null;
    });
  state.inFlight = poll;
  return poll;
};

/**
 * Healthy catch-up stays immediate; idle polls use the configured interval.
 * pollOnce owns transport cooldown for this timer and explicit callers alike.
 */
const scheduleNextPoll = (
  state: RpcWatcherControllerState,
  services: RpcWatcherServices,
  session: RpcWatcherSession,
  delayMs: number,
): void => {
  session.interval = setTimeout(() => {
    session.interval = null;
    if (state.session !== session || state.generation !== session.generation) return;
    session.advanced = false;
    void pollOnce(state, services).finally(() => {
      if (state.session !== session || state.generation !== session.generation) return;
      // Local j_anchor / pendingHistoryRange commits complete in <10ms; re-poll promptly instead of sleeping pollMs (up to 5s).
      const pendingCommit = session.pendingAnchor !== null || session.pendingHistoryRange !== null;
      const nextDelayMs = session.advanced || session.wakePending ? 0 : pendingCommit ? Math.min(25, session.pollMs) : session.pollMs;
      scheduleNextPoll(state, services, session, nextDelayMs);
    });
  }, delayMs);
};

/**
 * Owns external watcher lifecycle only. Runtime state remains the live ingress
 * target; single-flight and generation fences prevent a stopped poll from
 * writing after shutdown or into a later watcher session.
 */
export const createRpcWatcherController = (services: RpcWatcherServices): RpcWatcherMethods => {
  let resolve = (): void => {};
  const promise = new Promise<void>(settle => { resolve = settle; });
  const state: RpcWatcherControllerState = {
    session: null,
    inFlight: null,
    fatalError: null,
    generation: 0,
    lastScanProgress: { scannedThroughHeight: 0 },
    halted: { promise, resolve },
  };
  return {
    startWatching(env): void {
      services.assertStackBindingVerified();
      if (state.session) {
        rpcLog.debug('watcher.already_running', { chainId: services.chainId });
        return;
      }
      if (state.fatalError) {
        emitWatcherDebug(env, {
          event: 'j_watch_fatal_already_halted',
          message: state.fatalError.message,
          lastSyncedBlock: state.fatalError.lastSyncedBlock ?? state.lastScanProgress.scannedThroughHeight,
        });
        rpcLog.error('watcher.already_halted', { error: state.fatalError.message });
        return;
      }
      services.getDepository().removeAllListeners();
      services.getEntityRegistry().removeAllListeners();
      state.generation += 1;
      const session = createWatcherSession(env, state.generation, services);
      state.lastScanProgress = session.scanProgress;
      state.session = session;
      rpcLog.info('watcher.start', {
        chainId: services.chainId,
        pollMs: session.pollMs,
        depth: session.confirmationDepth,
        fromBlock: session.lastSyncedBlock + 1,
      });
      if (!session.manualPolling) {
        scheduleNextPoll(state, services, session, 0);
      }
      rpcLog.info('watcher.ready', {
        chainId: services.chainId,
        mode: session.manualPolling ? 'manual' : 'interval',
        pollMs: session.pollMs,
      });
    },

    async pollNow(): Promise<void> {
      await pollOnce(state, services);
    },

    wakeWatcher(): void {
      const session = state.session;
      if (!session || session.manualPolling) return;
      session.wakePending = true;
      // Without a timer the loop is inside a poll. It reads the flag when that poll ends.
      if (!session.interval) return;
      clearTimeout(session.interval);
      scheduleNextPoll(state, services, session, 0);
    },

    isWatching(): boolean {
      return state.session !== null;
    },

    stopWatching(): void {
      const session = state.session;
      state.generation += 1;
      state.session = null;
      if (session?.interval) clearTimeout(session.interval);
      if (session) {
        session.interval = null;
        session.rpcCooldown.releaseWait?.();
        state.lastScanProgress = session.scanProgress;
      }
      rpcLog.info('watcher.stopped', { chainId: services.chainId });
    },

    async stopWatchingAndWait(): Promise<void> {
      const inFlight = state.inFlight;
      this.stopWatching();
      if (inFlight) await inFlight;
    },

    getWatcherScanProgress() {
      return state.session?.scanProgress ?? state.lastScanProgress;
    },

    getHeadMovedAtMs() {
      return state.session?.readHead.movedAtMs ?? null;
    },

    getFinalizedHistoryConflictHeight() {
      return state.fatalError?.finalizedHistoryConflictHeight ?? null;
    },

    watcherHalted() {
      return state.halted.promise;
    },

    getWatcherProvenValues() {
      return [...(state.session?.provenValues.values() ?? [])];
    },
  };
};
