import { JURISDICTION } from '../../../../config/constants';
import { refillSigningBoundaries } from './rpc-watcher-checkpoints';
import { emptyDisputeReferences, referencesThrough } from '../../../../protocol/dispute/reference-state';
import { maxLogStepBlocks } from '../../receipt/log-pages';
import { readAuthenticatedReceiptRange } from '../../receipt-root';
import { rebuildWatcherDisputeReferences } from './rpc-watcher-reference-recovery';
import { getEntityCertifiedJAnchor, getValidatorJExpectedBlockHash } from '../../../machine/local-history';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import type { RuntimeReplica } from '../../../../runtime/types';
import { getJScanHistory } from '../../../../runtime/mempool/j-scan-carry';
import {
  findWatcherJurisdictionReplica,
  getMinimumCommittedSignerJHeight,
  getMinimumScannedSignerJHeight,
  isEntityReplicaRelevantToWatcher,
  isWatcherJHistoryRangeDurable,
  updateWatcherJurisdictionCursor,
} from '../../watcher';
import { resolveWatcherPollToBlock, rpcLog } from '../../rpc-public';
import {
  nextWatcherPollWindow,
  shouldAuditCanonicalWatcherState,
} from '../../watcher/observe/watcher-poll-policy';
import { startWatcherFromStorageAnchor } from './rpc-watcher-anchor-start';
import { auditWatcherCanonicalState } from './rpc-watcher-canonical';
import { applyAuthenticatedWatcherRange, receiptProfile } from './rpc-watcher-ingress';
import type { RpcWatcherServices, RpcWatcherSession, RpcWatcherTrace } from './rpc-watcher-types';

const stepLimit = (session: RpcWatcherSession, services: RpcWatcherServices, watcher: JReplica): number =>
  Math.min(session.maxBlocksPerPoll, watcher.watcherReads === 'every-block'
    ? JURISDICTION.J_WATCHER_EVERY_BLOCK_MAX_BLOCKS_PER_POLL
    : maxLogStepBlocks(services.logPageWidths));

type PollRequest = {
  session: RpcWatcherSession;
  services: RpcWatcherServices;
  trace: RpcWatcherTrace;
  isCancelled(): boolean;
  emitDebug(payload: Record<string, unknown>): void;
};

const isIngressPaused = (env: RuntimeReplica): boolean =>
  !!env.infrastructure?.persistenceQuiescing && !env.scenarioMode;

const pauseForQuiesce = (request: PollRequest, details: Record<string, unknown>): void => {
  request.emitDebug({
    event: 'j_watch_paused_persistence_quiescing',
    lastSyncedBlock: request.session.lastSyncedBlock,
    ...details,
  });
};

// The watcher owns the live scan. Only Entity frames own finality. The WAL
// cursor is a conservative restart point shared by all current local seats.
const commitScannedWatcherCursor = (
  session: RpcWatcherSession,
  services: RpcWatcherServices,
  watcher: JReplica,
): void => {
  const certified = getMinimumCommittedSignerJHeight(session.env, watcher);
  if (certified === null) return;
  const through = Math.min(session.lastSyncedBlock, certified);
  if (BigInt(through) <= watcher.blockNumber) return;
  updateWatcherJurisdictionCursor(
    session.env, through, services.depositoryAddress, services.chainId, session.disputeReferences,
  );
};

const waitForPendingHistory = (request: PollRequest): boolean => {
  const pending = request.session.pendingHistoryRange;
  if (!pending) return false;
  if (!isWatcherJHistoryRangeDurable(request.session.env, pending)) {
    const waitKey = `${pending.fromBlock}:${pending.toBlock}`;
    if (request.session.pendingHistoryWaitKey !== waitKey) {
      request.session.pendingHistoryWaitKey = waitKey;
      rpcLog.info('watcher.waiting_for_durable_history_range', {
        chainId: request.services.chainId,
        fromBlock: pending.fromBlock,
        toBlock: pending.toBlock,
        replicas: [...pending.replicaKeys],
      });
    }
    return true;
  }
  request.session.pendingHistoryRange = null;
  request.session.pendingHistoryWaitKey = '';
  return false;
};

const auditCanonicalStateWhenDue = async (
  request: PollRequest,
  currentBlock: number,
  fromBlock: number,
  safeToBlock: number,
  cancelled: () => boolean,
): Promise<boolean> => {
  const session = request.session;
  const nowMs = Date.now();
  const auditDue = shouldAuditCanonicalWatcherState({
    currentHead: currentBlock,
    lastObservedHead: session.lastObservedHead,
    nowMs,
    lastAuditAtMs: session.lastCanonicalAuditAtMs,
    hasRangeWork: fromBlock <= safeToBlock,
    hasPendingHistory: session.pendingHistoryRange !== null,
    hasPendingReorg: session.pendingRewindReplicaKeys.length > 0,
  });
  session.lastObservedHead = currentBlock;
  if (!auditDue) return false;
  request.trace.step = `verifyCanonicalState:${currentBlock}:${session.lastSyncedBlock}`;
  const rewound = await auditWatcherCanonicalState(
    session,
    session.env,
    currentBlock,
    request.services,
    request.emitDebug,
    cancelled,
  );
  if (cancelled()) return true;
  session.lastCanonicalAuditAtMs = nowMs;
  session.unfitPolls = 0;
  if (!rewound) return false;
  session.pendingHistoryRange = null;
  delete session.disputeReferences;
  session.scanProgress = { scannedThroughHeight: 0 };
  return true;
};

const resolveExpectedParent = (
  env: RuntimeReplica,
  watcherReplica: JReplica,
  parentHeight: number,
): { hash?: string; finalized: boolean } => {
  if (parentHeight <= 0) return { finalized: false };
  const relevantReplicas = [...env.state.eReplicas.entries()].filter(([, replica]) =>
    isEntityReplicaRelevantToWatcher(env, replica, watcherReplica),
  );
  const hashes = new Set(
    relevantReplicas
      .map(([replicaKey, replica]) =>
        getValidatorJExpectedBlockHash(replica.state, getJScanHistory(env, replicaKey, replica), parentHeight),
      )
      .filter((hash): hash is string => Boolean(hash)),
  );
  if (hashes.size > 1) {
    throw new Error(`J_HISTORY_RANGE_PARENT_DIVERGENCE:height=${parentHeight}`);
  }
  const hash = [...hashes][0];
  const finalized =
    hash !== undefined &&
    relevantReplicas.some(([, replica]) => {
      const anchor = getEntityCertifiedJAnchor(replica.state);
      return anchor?.height === parentHeight && anchor.hash === hash;
    });
  return hash === undefined ? { finalized } : { hash, finalized };
};

/**
 * Return the last block of a newly admitted range, including a page behind the shared cursor.
 * Both point refills and range ingress fence cancellation before enqueue.
 */
export const runWatcherPoll = async (request: PollRequest): Promise<number | undefined> => {
  const { session, services } = request;
  const cancelled = () => request.isCancelled() || isIngressPaused(session.env);
  if (isIngressPaused(session.env)) {
    pauseForQuiesce(request, { step: 'before-block-number' });
    return;
  }
  request.trace.step = 'eth_blockNumber';
  const currentBlock = await services.readCurrentBlockNumber();
  if (cancelled()) return;
  const safeHead = services.mode === 'tron' ? await services.readSafeBlockNumber() : currentBlock;
  if (cancelled()) return;
  const safeToBlock = safeHead - session.confirmationDepth;
  if (safeToBlock <= 0) return;
  const watcherReplica = findWatcherJurisdictionReplica(session.env, services.depositoryAddress, services.chainId);
  if (!watcherReplica) {
    throw new Error(`J_WATCHER_JURISDICTION_NOT_FOUND:poll:${services.chainId}:` + services.depositoryAddress);
  }
  request.trace.step = `anchorStart:${safeToBlock}`;
  if (await startWatcherFromStorageAnchor({
    session,
    services,
    watcherReplica,
    safeToBlock,
    isCancelled: request.isCancelled,
    isPaused: () => isIngressPaused(session.env),
    emitDebug: request.emitDebug,
  })) return;
  const nextFromBlock = (): number => {
    const minimumLocalScan = getMinimumScannedSignerJHeight(session.env, watcherReplica);
    const nextGlobalBlock = session.lastSyncedBlock + 1;
    return Math.min(nextGlobalBlock, minimumLocalScan === null ? nextGlobalBlock : minimumLocalScan + 1);
  };
  if (cancelled() || await auditCanonicalStateWhenDue(request, currentBlock, nextFromBlock(), safeToBlock, cancelled)) return;
  if (waitForPendingHistory(request)) return;
  if (await refillSigningBoundaries(session.env, watcherReplica, services, cancelled)) return;
  if (cancelled()) return;
  if (!session.disputeReferences) {
    const durableHeight = Number(watcherReplica.blockNumber);
    const target = getMinimumCommittedSignerJHeight(session.env, watcherReplica) ?? durableHeight;
    // Only active starts referenced by committed Entity state need eager recovery.
    // Fresh storage anchors have none: zero receipt reads regardless of chain age.
    // EVM recovery uses the same indexed filter and checks each page boundary.
    // Deployment-floor lookup belongs exclusively to lazy, hash-bound refill.
    let fromBlock = target + 1;
    for (const replica of session.env.state.eReplicas.values()) {
      if (!isEntityReplicaRelevantToWatcher(session.env, replica, watcherReplica)) continue;
      for (const account of replica.state.accounts.values()) {
        const start = account.activeDispute?.observedBlockNumber;
        if (start !== undefined) fromBlock = Math.min(fromBlock, Math.max(durableHeight + 1, start));
      }
    }
    const anchor = resolveExpectedParent(session.env, watcherReplica, target);
    if (fromBlock <= target && !anchor.hash) throw new Error(`J_DISPUTE_REFERENCE_ANCHOR_MISSING:${target}`);
    const references = await rebuildWatcherDisputeReferences({
      env: session.env, watcherReplica, fromBlock, toBlock: target, tipBlockHash: anchor.hash ?? '', targetFinalized: anchor.finalized,
      isCancelled: cancelled,
      references: referencesThrough(watcherReplica.disputeReferences ?? emptyDisputeReferences(), target),
      maxBlocksPerPoll: stepLimit(session, services, watcherReplica),
      readRange: (from, to) => {
        request.trace.fromBlock = from;
        request.trace.toBlock = to;
        return readAuthenticatedReceiptRange(
          (method, params) => services.provider.send(method, params), from, to, [services.depositoryAddress],
          receiptProfile(services, watcherReplica, to, safeHead, { checkpoints: () => [], widths: services.logPageWidths }),
          services.sendAuthenticatedBatch);
      },
    });
    if (!references || cancelled()) return;
    session.disputeReferences = references;
    // The restored private suffix has no durable cache. Reauthenticate it on
    // the normal scan path before it can become a cursor carrying that cache.
    session.lastSyncedBlock = Math.min(session.lastSyncedBlock, target);
  }
  const fromBlock = nextFromBlock();
  commitScannedWatcherCursor(session, services, watcherReplica);
  if (fromBlock > safeToBlock) {
    // The canonical audit validated the restored local frontier. Report that
    // scan without promoting the Entity-certified semantic cursor.
    session.scanProgress = { scannedThroughHeight: safeToBlock };
    return;
  }
  const toBlock = resolveWatcherPollToBlock(fromBlock, safeToBlock, stepLimit(session, services, watcherReplica));
  request.trace.fromBlock = fromBlock;
  request.trace.toBlock = toBlock;
  const parent = resolveExpectedParent(session.env, watcherReplica, fromBlock - 1);
  const through = await applyAuthenticatedWatcherRange({
    activeEnv: session.env,
    watcherReplica,
    currentBlock,
    ...(services.mode === 'tron' ? { nativeSolidifiedThroughHeight: safeHead } : {}),
    fromBlock,
    toBlock,
    ...(parent.hash ? { expectedParentHash: parent.hash } : {}),
    expectedParentFinalized: parent.finalized,
    session,
    services,
    isCancelled: request.isCancelled,
    isPaused: () => isIngressPaused(session.env),
    pause: details => pauseForQuiesce(request, details),
    emitDebug: request.emitDebug,
    setStep: step => {
      request.trace.step = step;
    },
  });
  if (through === null) return;
  session.scanProgress = { scannedThroughHeight: Math.max(session.scanProgress.scannedThroughHeight, through) };
  session.transientFailures = 0;
  // The logs behind the end of a cut step are listed again by the next one. Its size bounds how many.
  const grown = nextWatcherPollWindow(through < toBlock ? through - fromBlock + 1 : session.maxBlocksPerPoll, true);
  // Retained RPC pressure must suppress both retry bursts and window regrowth.
  session.maxBlocksPerPoll = session.rpcCooldown.backoffMs === 0 ? grown : Math.min(session.maxBlocksPerPoll, grown);
  return through;
};
