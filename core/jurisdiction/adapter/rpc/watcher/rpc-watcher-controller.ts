import { BLOCKCHAIN } from '../../../../config/constants';
import type { RuntimeReplica } from '../../../../runtime/types';
import { isRuntimeMempoolCapacityError } from '../../../../runtime/mempool/input-queue';
import {
  nextWatcherPollWindow,
  nextWatcherRpcBackoffMs,
  watcherPollWindowLimit,
} from '../../watcher/observe/watcher-poll-policy';
import { isDebugEventEmitter } from '../../rpc-utils';
import { haltProcessForFatalWatcherError, watcherErrorDetails, watcherErrorMessage } from '../rpc-boundary';
import { rpcLog } from '../../rpc-public';
import { getMinimumScannedSignerJHeight, getWatcherStartBlock } from '../../watcher';
import { requireWatcherJurisdictionReplica } from '../../watcher/observe/watcher-replica';
import { runWatcherPoll } from './rpc-watcher-poll';
import { readWatcherHostedJAnchor, revalidateWatcherHostedJAnchor } from './rpc-watcher-anchor-start';
import { createWatchedErc20TokenReader } from '../../rpc-watcher-inputs';
import type {
  ActiveRpcWatcherSession,
  RpcWatcherControllerState,
  RpcWatcherMethods,
  RpcWatcherReadScope,
  RpcWatcherServices,
  RpcWatcherSession,
  RpcWatcherTrace,
} from './rpc-watcher-types';

const emitWatcherDebug = (session: RpcWatcherSession, payload: Record<string, unknown>): void => {
  const p2p = session.env.infrastructure?.p2p;
  if (!isDebugEventEmitter(p2p)) return;
  p2p.sendDebugEvent({
    level: 'info',
    code: 'J_WATCH_RPC',
    ...payload,
  });
};

export const resolveRpcWatcherPollMs = (configured: number | undefined): number => {
  if (configured === undefined) return BLOCKCHAIN.J_WATCHER_POLL_INTERVAL_MS;
  if (!Number.isSafeInteger(configured) || configured <= 0) {
    throw new Error(`J_WATCHER_POLL_INTERVAL_INVALID:${String(configured)}`);
  }
  return configured;
};

const createWatcherSession = (
  env: RuntimeReplica,
  generation: number,
  abort: AbortController,
  reads: RpcWatcherReadScope,
): ActiveRpcWatcherSession => {
  const { services } = reads;
  const startBlock = getWatcherStartBlock(env, services.depositoryAddress, services.chainId);
  const localScan = getMinimumScannedSignerJHeight(
    env,
    requireWatcherJurisdictionReplica(env, services.depositoryAddress, services.chainId, 'session-start'),
  );
  let session: ActiveRpcWatcherSession;
  const readWatchedErc20Tokens = createWatchedErc20TokenReader(
    services.getDepository(),
    calls => services.sendAuthenticatedBatch(calls),
    payload => emitWatcherDebug(session, payload),
  );
  session = {
    env,
    generation,
    abort,
    reads,
    interval: null,
    manualPolling: env.scenarioMode === true,
    confirmationDepth: services.resolveFinalityDepth(env.scenarioMode === true),
    pollMs: resolveRpcWatcherPollMs(services.watchPollMs),
    // Reuse the common authenticated suffix after restore; the first poll
    // audits its canonical anchor/frontier before applying or reporting it.
    lastSyncedBlock: Math.max(0, startBlock - 1, localScan ?? 0),
    scanProgress: { scannedThroughHeight: 0, replicaScannedThrough: {} },
    pendingBlocks: new Map(),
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
    lastCanonicalAuditAtMs: 0,
    transientFailures: 0,
    lastTransientLogAtMs: 0,
    rpcCooldown: { backoffMs: 0, untilMs: 0, releaseWait: null },
    maxBlocksPerPoll: services.pollWindowLimit ?? watcherPollWindowLimit(services.mode),
    txCounter: { value: 0, _seenLogs: { set: new Set<string>(), order: [] } },
    readWatchedErc20Tokens,
  };
  return session;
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
  rpcUrl: services.rpcUrl,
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
  emitWatcherDebug(session, {
    event: 'j_watch_transient_rpc_unavailable',
    message,
    chainId: services.chainId,
    rpcUrl: services.rpcUrl,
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
    emitWatcherDebug(session, {
      event: 'j_watch_shutdown_poll_aborted',
      message,
      chainId: services.chainId,
      rpcUrl: services.rpcUrl,
      step: trace.step,
      fromBlock: trace.fromBlock,
      toBlock: trace.toBlock,
      lastSyncedBlock: session.lastSyncedBlock,
    });
    return;
  }
  const transportUnavailable =
    services.isTransientRpcUnavailable(error);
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
  emitWatcherDebug(session, fatalPayload);
  state.fatalError = message;
  if (session.interval) clearTimeout(session.interval);
  session.interval = null;
  state.lastScanProgress = session.scanProgress;
  state.session = null;
  emitWatcherDebug(session, { ...fatalPayload, event: 'j_watch_fatal_halt' });
  rpcLog.error('watcher.fatal_exit', fatalPayload);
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

const pollOnce = (state: RpcWatcherControllerState): Promise<void> => {
  const session = state.session;
  if (!session) return Promise.resolve();
  if (state.inFlight) return state.inFlight;
  const { services } = session.reads;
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
      const before = session.lastSyncedBlock;
      await runWatcherPoll({
        session,
        services,
        trace,
        isCancelled,
        emitDebug: payload => emitWatcherDebug(session, payload),
      });
      if (!isCancelled() && session.lastSyncedBlock > before) {
        session.rpcCooldown.backoffMs = nextWatcherRpcBackoffMs(session.rpcCooldown.backoffMs, true);
      }
    })
    .catch(error => handlePollFailure(state, services, session, trace, error))
    .finally(() => {
      session.rpcCooldown.untilMs = performance.now() + session.rpcCooldown.backoffMs;
      state.inFlight = null;
      state.inFlightOwner = null;
      if (state.session !== session) session.reads.close();
    });
  state.inFlight = poll;
  state.inFlightOwner = session;
  return poll;
};

/**
 * Healthy catch-up stays immediate; idle polls use the configured interval.
 * pollOnce owns transport cooldown for this timer and explicit callers alike.
 */
const scheduleNextPoll = (
  state: RpcWatcherControllerState,
  session: ActiveRpcWatcherSession,
  delayMs: number,
): void => {
  session.interval = setTimeout(() => {
    if (state.session !== session || state.generation !== session.generation) return;
    const before = session.lastSyncedBlock;
    void pollOnce(state).finally(() => {
      if (state.session !== session || state.generation !== session.generation) return;
      const advanced = session.lastSyncedBlock > before;
      scheduleNextPoll(state, session, advanced ? 0 : session.pollMs);
    });
  }, delayMs);
};

/**
 * Owns external watcher lifecycle only. Runtime state remains the live ingress
 * target; single-flight and generation fences prevent a stopped poll from
 * writing after shutdown or into a later watcher session.
 */
export const createRpcWatcherController = (
  openReads: (signal: AbortSignal) => RpcWatcherReadScope,
): RpcWatcherMethods => {
  const state: RpcWatcherControllerState = {
    session: null,
    inFlight: null,
    inFlightOwner: null,
    fatalError: null,
    generation: 0,
    lastScanProgress: { scannedThroughHeight: 0, replicaScannedThrough: {} },
  };
  return {
    startWatching(env): void {
      if (state.session) {
        rpcLog.debug('watcher.already_running', { chainId: state.session.reads.services.chainId });
        return;
      }
      const abort = new AbortController();
      const reads = openReads(abort.signal);
      const { services } = reads;
      state.generation += 1;
      let session: ActiveRpcWatcherSession;
      try {
        services.assertStackBindingVerified();
        session = createWatcherSession(env, state.generation, abort, reads);
      } catch (error) {
        reads.close();
        throw error;
      }
      state.lastScanProgress = session.scanProgress;
      state.session = session;
      if (state.fatalError) {
        emitWatcherDebug(session, {
          event: 'j_watch_fatal_already_halted',
          message: state.fatalError,
          lastSyncedBlock: session.lastSyncedBlock,
        });
        rpcLog.error('watcher.already_halted', { error: state.fatalError });
        return;
      }
      rpcLog.info('watcher.start', {
        chainId: services.chainId,
        pollMs: session.pollMs,
        depth: session.confirmationDepth,
        fromBlock: session.lastSyncedBlock + 1,
      });
      if (!session.manualPolling) {
        scheduleNextPoll(state, session, 0);
      }
      rpcLog.info('watcher.ready', {
        chainId: services.chainId,
        mode: session.manualPolling ? 'manual' : 'interval',
        pollMs: session.pollMs,
      });
    },

    async pollNow(): Promise<void> {
      await pollOnce(state);
    },

    getWatcherCurrentBlockNumber(): Promise<number> {
      const session = state.session;
      if (!session) throw new Error('J_WATCHER_NOT_RUNNING');
      return session.reads.services.readCurrentBlockNumber();
    },

    isWatching(): boolean {
      return state.session !== null;
    },

    stopWatching(): void {
      const session = state.session;
      if (!session) return;
      state.generation += 1;
      state.session = null;
      if (session.interval) clearTimeout(session.interval);
      session.interval = null;
      session.abort.abort();
      session.rpcCooldown.releaseWait?.();
      state.lastScanProgress = session.scanProgress;
      if (state.inFlightOwner !== session) session.reads.close();
      rpcLog.info('watcher.stopped', { chainId: session.reads.services.chainId });
    },

    async stopWatchingAndWait(): Promise<void> {
      const inFlight = state.inFlight;
      this.stopWatching();
      if (inFlight) await inFlight;
    },

    getWatcherScanProgress() {
      return state.session?.scanProgress ?? state.lastScanProgress;
    },

    readPendingHostedJAnchor(replica) {
      return state.session && !state.fatalError ? readWatcherHostedJAnchor(state.session, replica) : null;
    },

    revalidatePendingHostedJAnchor(replica, claim) {
      return state.session && !state.fatalError
        ? revalidateWatcherHostedJAnchor(state.session, replica, claim)
        : Promise.resolve(false);
    },

    getWatcherProvenValues() {
      return [...(state.session?.provenValues.values() ?? [])];
    },
  };
};
