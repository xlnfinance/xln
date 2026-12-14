import { emptyDisputeReferences, referencesThrough } from '../../events/dispute/reference-state';
import { readAuthenticatedReceiptRange } from '../../receipt-root';
import { rebuildWatcherDisputeReferences } from './rpc-watcher-reference-recovery';
import { compareStableText } from '../../../../protocol/serialization';
import { getEntityCertifiedJAnchor, getValidatorJExpectedBlockHash } from '../../../machine/local-history';
import type { RuntimeReplica } from '../../../../runtime/types';
import { getJScanHistory } from '../../../../runtime/mempool/j-scan-carry';
import {
  findWatcherJurisdictionReplica,
  getMinimumCommittedSignerJHeight,
  getMinimumScannedSignerJHeight,
  getWatcherStartBlock,
  isEntityReplicaRelevantToWatcher,
  isWatcherJHistoryRangeDurable,
  resolveCommittedWatcherCursor,
  updateWatcherJurisdictionCursor,
} from '../../watcher';
import { resolveWatcherPollToBlock, rpcLog } from '../../rpc-public';
import {
  nextWatcherPollWindow,
  watcherPollWindowLimit,
  shouldAuditCanonicalWatcherState,
} from '../../watcher/observe/watcher-poll-policy';
import { startWatcherFromStorageAnchor } from './rpc-watcher-anchor-start';
import { auditWatcherCanonicalState } from './rpc-watcher-canonical';
import { applyAuthenticatedWatcherRange } from './rpc-watcher-ingress';
import type { RpcWatcherServices, RpcWatcherSession, RpcWatcherTrace } from './rpc-watcher-types';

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

const commitScannedWatcherCursor = (session: RpcWatcherSession, services: RpcWatcherServices): number => {
  const env = session.env;
  const currentCursor = Math.max(0, getWatcherStartBlock(env, services.depositoryAddress, services.chainId) - 1);
  const watcherReplica = findWatcherJurisdictionReplica(env, services.depositoryAddress, services.chainId);
  if (!watcherReplica) {
    throw new Error(`J_WATCHER_JURISDICTION_NOT_FOUND:cursor:${services.chainId}:` + services.depositoryAddress);
  }
  // Empty authenticated tails are deliberately not durable Runtime progress.
  // Only the Entity-certified common prefix may advance the WAL cursor.
  const certifiedCursor = getMinimumCommittedSignerJHeight(env, watcherReplica);
  const durableCandidate =
    certifiedCursor === null ? currentCursor : Math.min(session.lastSyncedBlock, certifiedCursor);
  const resolvedCursor = resolveCommittedWatcherCursor(env, session.pendingBlocks, durableCandidate, currentCursor);
  if (resolvedCursor > currentCursor) {
    updateWatcherJurisdictionCursor(env, resolvedCursor, services.depositoryAddress, services.chainId, session.disputeReferences);
  }
  return resolvedCursor;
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

const rememberScanProgress = (session: RpcWatcherSession, services: RpcWatcherServices, scannedThroughHeight: number): void => {
  const watcherReplica = findWatcherJurisdictionReplica(session.env, services.depositoryAddress, services.chainId);
  if (!watcherReplica) return;
  const byReplica = new Map(Object.entries(session.scanProgress.replicaScannedThrough));
  for (const [key, replica] of session.env.state.eReplicas.entries()) {
    if (!isEntityReplicaRelevantToWatcher(session.env, replica, watcherReplica)) continue;
    byReplica.set(key, Math.max(byReplica.get(key) ?? 0, scannedThroughHeight));
  }
  session.scanProgress = {
    scannedThroughHeight: Math.max(session.scanProgress.scannedThroughHeight, scannedThroughHeight),
    replicaScannedThrough: Object.fromEntries(
      [...byReplica.entries()].sort(([left], [right]) => compareStableText(left, right)),
    ),
  };
};

const auditCanonicalStateWhenDue = async (
  request: PollRequest,
  currentBlock: number,
  fromBlock: number,
  safeToBlock: number,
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
  const rewound = await auditWatcherCanonicalState(session, session.env, currentBlock, request.services, request.emitDebug);
  session.lastCanonicalAuditAtMs = nowMs;
  if (!rewound) return false;
  session.pendingHistoryRange = null;
  delete session.disputeReferences;
  session.scanProgress = { scannedThroughHeight: 0, replicaScannedThrough: {} };
  return true;
};

const resolveExpectedParent = (
  env: RuntimeReplica,
  watcherReplica: NonNullable<ReturnType<typeof findWatcherJurisdictionReplica>>,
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
 * Executes one watcher poll. Every return before applyAuthenticatedWatcherRange
 * is read-only; that function owns the final cancellation/quiesce fences.
 */
export const runWatcherPoll = async (request: PollRequest): Promise<void> => {
  const { session, services } = request;
  if (isIngressPaused(session.env)) {
    pauseForQuiesce(request, { step: 'before-block-number' });
    return;
  }
  request.trace.step = 'eth_blockNumber';
  const currentBlock = await services.readCurrentBlockNumber();
  if (request.isCancelled()) return;
  const safeHead = services.mode === 'tron' ? await services.readSafeBlockNumber() : currentBlock;
  const safeToBlock = safeHead - session.confirmationDepth;
  if (safeToBlock <= 0) return;
  const watcherReplica = findWatcherJurisdictionReplica(session.env, services.depositoryAddress, services.chainId);
  if (!watcherReplica) {
    throw new Error(`J_WATCHER_JURISDICTION_NOT_FOUND:poll:${services.chainId}:` + services.depositoryAddress);
  }
  // Startup imports J before its owned Entities. With no local consumer there
  // is no history to admit. Keep every cursor unchanged so the first Entity
  // still authenticates its storage anchor or full required history normally.
  if (![...session.env.state.eReplicas.values()].some(replica =>
    isEntityReplicaRelevantToWatcher(session.env, replica, watcherReplica))) return;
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
  if (await auditCanonicalStateWhenDue(request, currentBlock, nextFromBlock(), safeToBlock)) return;
  if (waitForPendingHistory(request)) return;
  if (!session.disputeReferences) {
    const durableHeight = Number(watcherReplica.blockNumber);
    const target = getMinimumCommittedSignerJHeight(session.env, watcherReplica) ?? durableHeight;
    // Only active starts referenced by committed Entity state need eager recovery.
    // Fresh storage anchors have none: zero receipt reads regardless of chain age.
    // Worst case: N = max(0, target - max(durable+1, earliestStart) + 1),
    // P = ceil(N/256): <= 2(N+P) header reads + all transactions' receipts
    // in those N blocks. Chain age before the earliest start adds no reads.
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
      isCancelled: () => request.isCancelled() || isIngressPaused(session.env),
      references: referencesThrough(watcherReplica.disputeReferences ?? emptyDisputeReferences(), target),
      ...(services.receiptBatch ? { receiptBatch: services.receiptBatch } : {}),
      readRange: (from, to, receiptBatch) => readAuthenticatedReceiptRange(
        (method, params) => services.provider.send(method, params), from, to, [services.depositoryAddress],
        services.mode === 'tron'
          ? { commitment: 'tron-complete-receipts', nativeRpc: { chainId: services.chainId,
              rpcUrl: services.rpcUrl ?? '', solidifiedThroughHeight: safeHead } }
          : {
              commitment: 'ethereum-trie',
              ...(services.headerBatchCalls === undefined ? {} : { headerBatchCalls: services.headerBatchCalls }),
              ...(services.readReceiptBlockRange ? { readBlockRange: services.readReceiptBlockRange } : {}),
              ...(receiptBatch ? { receiptBatch } : {}),
            }, services.sendAuthenticatedBatch),
    });
    if (!references || request.isCancelled() || isIngressPaused(session.env)) return;
    session.disputeReferences = references;
    // The restored private suffix has no durable cache. Reauthenticate it on
    // the normal scan path before it can become a cursor carrying that cache.
    session.lastSyncedBlock = Math.min(session.lastSyncedBlock, target);
  }
  const fromBlock = nextFromBlock();
  const committedCursor = commitScannedWatcherCursor(session, services);
  if (fromBlock > safeToBlock) {
    // The canonical audit validated the restored local frontier. Report that
    // scan without promoting the Entity-certified semantic cursor.
    rememberScanProgress(session, services, Math.min(Math.max(session.lastSyncedBlock, committedCursor), safeToBlock));
    return;
  }
  const toBlock = resolveWatcherPollToBlock(fromBlock, safeToBlock, session.maxBlocksPerPoll);
  request.trace.fromBlock = fromBlock;
  request.trace.toBlock = toBlock;
  const parent = resolveExpectedParent(session.env, watcherReplica, fromBlock - 1);
  const committed = await applyAuthenticatedWatcherRange({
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
  if (!committed) return;
  rememberScanProgress(session, services, toBlock);
  if (services.pollWindowLimit !== undefined) {
    rpcLog.info('watcher.authenticated_range', {
      chainId: services.chainId,
      fromBlock,
      toBlock,
      committedBeforeRange: committedCursor,
      pollWindowLimit: services.pollWindowLimit,
    });
  }
  session.transientFailures = 0;
  // Retained RPC pressure must suppress both retry bursts and window regrowth.
  if (session.rpcCooldown.backoffMs === 0) {
    session.maxBlocksPerPoll = nextWatcherPollWindow(
      session.maxBlocksPerPoll,
      true,
      services.pollWindowLimit ?? watcherPollWindowLimit(services.mode),
    );
  }
};
