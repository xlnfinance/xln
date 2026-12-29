import { watcherLogSources } from '../../receipt/log-quorum';
import { heartbeat } from '../../../machine/history/j-prefix-anchors';
import { isEntityReplicaRelevantToWatcher, needsSigningBoundaries } from '../../watcher/observe/watcher-replica';
import { disputeReferenceFilter } from '../../events/dispute/log-reference';
import { createRpcSecretRegistry } from '../../events/dispute/revealed-secrets';
import type { RuntimeReplica, RuntimeInput } from '../../../../runtime/types';
import {
  applyJBlockHeadersIngressTransform,
  enqueueJHistoryRange,
  getMinimumScannedSignerJHeight,
  type PendingWatcherJHistoryRange,
  type findWatcherJurisdictionReplica,
  processEventBatch,
  settleSeenLogs,
  stageSeenLogs,
} from '../../watcher';
import { prepareAuthenticatedWatcherIngress } from '../../rpc-public';
import { readAuthenticatedReceiptRange, type ReceiptReadProfile } from '../../receipt-root';
import { buildTrackedExternalOwners } from '../../rpc-watcher-inputs';
import { decodeAuthenticatedWatcherEvents } from '../../rpc-watcher-events';
import type {
  RpcWatcherServices,
  RpcWatcherSession,
} from './rpc-watcher-types';
import type { JEvent } from '../../types';

type WatcherReplica = NonNullable<ReturnType<typeof findWatcherJurisdictionReplica>>;

/** How the watcher reads one range: the node's list of events names the blocks, unless the jurisdiction asks for every
 * block. TRON has no receipt root, so the complete receipts of a block are taken as the node attests them, and only
 * below its solidified head. */
export const receiptProfile = (
  services: RpcWatcherServices,
  watcherReplica: WatcherReplica,
  toBlock: number,
  solidifiedThroughHeight: number | undefined,
  indexed: Omit<NonNullable<ReceiptReadProfile['indexedEvents']>, 'quorum'>,
): ReceiptReadProfile => {
  const { chainId, rpcUrl, mode } = services;
  const discovery = watcherReplica.watcherReads === 'every-block'
    ? {}
    : { indexedEvents: { ...indexed, ...watcherLogSources(watcherReplica, rpcUrl) } };
  if (mode !== 'tron') return { chainId, commitment: 'ethereum-trie', ...discovery };
  if (!rpcUrl) throw new Error('J_AUTHORITY_NATIVE_RPC_SOURCE_MISSING');
  if (solidifiedThroughHeight === undefined || solidifiedThroughHeight < toBlock) {
    throw new Error('J_AUTHORITY_NATIVE_UNSOLIDIFIED_RANGE');
  }
  return { chainId, commitment: 'tron-complete-receipts', ...discovery, nativeRpc: { chainId, rpcUrl, solidifiedThroughHeight } };
};

export type AuthenticatedWatcherRangeRequest = {
  activeEnv: RuntimeReplica;
  watcherReplica: WatcherReplica;
  currentBlock: number;
  nativeSolidifiedThroughHeight?: number;
  fromBlock: number;
  toBlock: number;
  expectedParentHash?: string;
  expectedParentFinalized: boolean;
  session: RpcWatcherSession;
  services: RpcWatcherServices;
  isCancelled(): boolean;
  isPaused(): boolean;
  pause(details: Record<string, unknown>): void;
  emitDebug(payload: Record<string, unknown>): void;
  setStep(step: string): void;
};

const requireWatcherBlockHash = (
  events: readonly JEvent[],
  blockNumber: number,
): string => {
  const blockHash = events[0]?.blockHash;
  if (!blockHash) throw new Error(`J_EVENT_WATCHER_BLOCK_HASH_MISSING:${blockNumber}`);
  return blockHash;
};

const groupEventsByBlock = (
  events: readonly JEvent[],
): Map<number, JEvent[]> => {
  const byBlock = new Map<number, JEvent[]>();
  for (const event of events) {
    const blockNumber = event.blockNumber;
    const blockEvents = byBlock.get(blockNumber);
    if (blockEvents) blockEvents.push(event);
    else byBlock.set(blockNumber, [event]);
  }
  return byBlock;
};

const buildObservedRuntimeInputs = (
  request: AuthenticatedWatcherRangeRequest,
  events: readonly JEvent[],
  authorityTxsByBlock: ReadonlyMap<number, RuntimeInput['runtimeTxs']>,
): RuntimeInput[] => {
  const observedInputs: RuntimeInput[] = [];
  const byBlock = groupEventsByBlock(events);
  for (const [blockNumber, blockEvents] of byBlock) {
    request.setStep(`processEventBatch:${blockNumber}`);
    const builtInput = processEventBatch(
      blockEvents,
      request.activeEnv,
      blockNumber,
      requireWatcherBlockHash(blockEvents, blockNumber),
      request.session.txCounter,
      'rpc',
      request.services.depositoryAddress,
      true,
      'chain',
      request.services.chainId,
      request.fromBlock <= request.session.lastSyncedBlock,
      authorityTxsByBlock.get(blockNumber) ?? [],
    );
    if (builtInput) observedInputs.push(builtInput);
  }
  for (const [blockNumber, authorityTxs] of authorityTxsByBlock) {
    if (byBlock.has(blockNumber) || authorityTxs.length === 0) continue;
    observedInputs.push({ timestamp: blockNumber, runtimeTxs: [...authorityTxs], entityInputs: [] });
  }
  const eventCounts: Record<string, number> = {};
  for (const event of events) {
    eventCounts[event.name] = (eventCounts[event.name] ?? 0) + 1;
  }
  request.emitDebug({
    event: 'j_watch_batch',
    fromBlock: request.fromBlock,
    toBlock: request.toBlock,
    chainTip: request.currentBlock,
    confirmationDepth: request.session.confirmationDepth,
    blockCount: byBlock.size,
    rawEventCount: events.length,
    eventCounts,
  });
  return observedInputs;
};

const rememberPendingHistoryRange = (
  session: RpcWatcherSession,
  pendingRange: PendingWatcherJHistoryRange,
): void => {
  if (session.pendingHistoryRange) {
    throw new Error('J_WATCHER_PENDING_SCAN_ALREADY_EXISTS');
  }
  session.pendingHistoryRange = pendingRange;
};

const commitAuthenticatedRange = (
  request: AuthenticatedWatcherRangeRequest,
  inputs: RuntimeInput[],
  headers: ReturnType<typeof applyJBlockHeadersIngressTransform>,
  tipBlockHash: string,
): void => {
  const replicaKeys = enqueueJHistoryRange(
    request.activeEnv,
    inputs,
    request.toBlock,
    tipBlockHash,
    request.services.depositoryAddress,
    headers,
    request.services.chainId,
    request.fromBlock,
  );
  if (replicaKeys.scannedReplicaKeys.length > 0) {
    rememberPendingHistoryRange(request.session, {
      fromBlock: request.fromBlock,
      toBlock: request.toBlock,
      tipBlockHash,
      replicaKeys: new Set(replicaKeys.scannedReplicaKeys),
    });
  }
  request.session.lastSyncedBlock = Math.max(
    request.session.lastSyncedBlock,
    request.toBlock,
  );
};

/**
 * Reads one authenticated receipt range and converts it into Runtime ingress.
 * The cancellation and quiesce fences immediately before commit are protocol
 * boundaries: external I/O completed, but Runtime has not been touched yet.
 * Returns the last block that was admitted, which may be below the one asked for, or null when nothing was.
 */
export const applyAuthenticatedWatcherRange = async (
  asked: AuthenticatedWatcherRangeRequest,
): Promise<number | null> => {
  asked.setStep('resolveDepository');
  const depositoryAddress = (await asked.services.getLiveDepositoryAddress()).toLowerCase();
  asked.setStep('resolveEntityRegistry');
  const entityRegistryAddress = (await asked.services.getLiveEntityRegistryAddress()).toLowerCase();
  asked.setStep('resolveErc20Registry');
  const watchedTokens = await asked.session.readWatchedErc20Tokens();
  asked.setStep('authenticatedReceipts');
  const trackedOwners = buildTrackedExternalOwners(asked.activeEnv);
  const signingBases = [...asked.activeEnv.state.eReplicas.values()]
    .filter(replica => needsSigningBoundaries(replica) &&
      isEntityReplicaRelevantToWatcher(asked.activeEnv, replica, asked.watcherReplica))
    .map(replica => replica.state.lastFinalizedJHeight);
  const authenticatedRange = await readAuthenticatedReceiptRange(
    (method, params) => asked.services.provider.send(method, params),
    asked.fromBlock,
    asked.toBlock,
    [
      depositoryAddress,
      entityRegistryAddress,
      ...watchedTokens.map(token => token.address),
    ],
    receiptProfile(asked.services, asked.watcherReplica, asked.toBlock, asked.nativeSolidifiedThroughHeight, {
      checkpoints: through => signingBases.flatMap(base => [base + 1, base + heartbeat, through - through % heartbeat]),
      widths: asked.services.logPageWidths,
      wallet: { tokens: watchedTokens.map(token => token.address), owners: [...trackedOwners.keys()] },
    }),
    asked.services.sendAuthenticatedBatch,
  );
  if (asked.isCancelled()) return null;
  const tip = authenticatedRange.headers.at(-1);
  if (!tip) throw new Error('J_AUTHENTICATED_RANGE_TIP_UNAVAILABLE');
  // Everything below speaks of the blocks that were read, not of the blocks that were asked for.
  const request = { ...asked, toBlock: tip.jHeight };
  const authenticatedIngress = prepareAuthenticatedWatcherIngress(
    authenticatedRange,
    request.expectedParentHash
      ? {
          height: request.fromBlock - 1,
          hash: request.expectedParentHash,
          finalized: request.expectedParentFinalized,
        }
      : undefined,
  );
  const currentOwners = buildTrackedExternalOwners(request.activeEnv);
  if ([...currentOwners.keys()].some(owner => !trackedOwners.has(owner))) return null;
  const tokenByAddress = new Map(watchedTokens.map(token => [token.address, token]));
  const inboxEvents: JEvent[] = [];
  const decoded = await decodeAuthenticatedWatcherEvents({
    ...(request.services.inboxes?.active() ? { inboxEvents } : {}),
    env: request.activeEnv,
    watcherReplica: request.watcherReplica,
    logs: authenticatedIngress.logs,
    ...(request.session.disputeReferences ? { disputeReferences: request.session.disputeReferences } : {}),
    readDisputeReferenceLogs: (event, from, to) => {
      if (from === undefined || from < 1) throw new Error('J_DISPUTE_EVENT_START_BLOCK_MISSING');
      return request.services.provider.getLogs(disputeReferenceFilter(event, depositoryAddress, from, to));
    },
    secretRegistry: finalizedAt => createRpcSecretRegistry(
      request.services.provider,
      hashes => request.services.readSecretReveals(hashes, {
        height: request.toBlock, hash: tip.jBlockHash, stateRoot: authenticatedRange.tipStateRoot,
      }),
      depositoryAddress,
      request.watcherReplica.entityRegistryDeploymentBlock ?? 1, finalizedAt,
    ),
    ...(request.services.readTokenRegistry ? { readTokenRegistry: request.services.readTokenRegistry } : {}),
    depositoryAddress,
    entityRegistryAddress,
    tokenByAddress,
    trackedOwners: currentOwners,
    observedThroughHeight: request.toBlock,
    observedTipBlockHash: authenticatedIngress.tipBlockHash,
    observedHeadHeight: request.currentBlock,
    confirmationDepth: request.session.confirmationDepth,
  });
  if (request.isCancelled()) {
    request.emitDebug({
      event: 'j_watch_shutdown_poll_aborted',
      message: 'watcher cancellation observed before J-event ingress',
      chainId: request.services.chainId,
      step: 'before-process-event-batch',
      fromBlock: request.fromBlock,
      toBlock: request.toBlock,
      lastSyncedBlock: request.session.lastSyncedBlock,
    });
    return null;
  }
  if (decoded.events.length > 0 && request.isPaused()) {
    request.pause({
      step: 'before-process-event-batch',
      fromBlock: request.fromBlock,
      toBlock: request.toBlock,
      rawEventCount: decoded.events.length,
    });
    return null;
  }
  // A signer can be imported while receipt authentication awaits RPC. Its
  // certified prefix may precede this range: admitting 515..770 to a signer
  // anchored at 2 makes pending-history wait forever for missing 3..514.
  // Re-read from the current minimum before publishing any of these inputs.
  if ([...buildTrackedExternalOwners(request.activeEnv).keys()].some(owner => !trackedOwners.has(owner))) return null;
  const minimumLocalScan = getMinimumScannedSignerJHeight(request.activeEnv, request.watcherReplica);
  if (minimumLocalScan !== null && request.fromBlock > minimumLocalScan + 1) {
    request.emitDebug({
      event: 'j_watch_range_rebased_after_signer_import',
      fromBlock: request.fromBlock,
      toBlock: request.toBlock,
      nextFromBlock: minimumLocalScan + 1,
    });
    return null;
  }
  stageSeenLogs(request.session.txCounter);
  let enqueued = false;
  try {
    enqueued = ingestAuthenticatedRange(request, decoded, authenticatedIngress);
    if (!enqueued) return null;
    request.services.inboxes?.publish(depositoryAddress, request.fromBlock, request.toBlock, inboxEvents);
    return request.toBlock;
  } finally {
    settleSeenLogs(request.session.txCounter, enqueued);
  }
};

const ingestAuthenticatedRange = (
  request: AuthenticatedWatcherRangeRequest,
  decoded: Awaited<ReturnType<typeof decodeAuthenticatedWatcherEvents>>,
  authenticatedIngress: ReturnType<typeof prepareAuthenticatedWatcherIngress>,
): boolean => {
  const observedInputs = decoded.events.length > 0 || decoded.authorityTxsByBlock.size > 0
    ? buildObservedRuntimeInputs(request, decoded.events, decoded.authorityTxsByBlock)
    : [];
  if (request.isCancelled()) return false;
  if (request.isPaused()) {
    request.pause({
      step: authenticatedIngress.logs.length > 0
        ? 'before-authenticated-history-range-ingress'
        : 'before-authenticated-empty-range-ingress',
      fromBlock: request.fromBlock,
      toBlock: request.toBlock,
      rawEventCount: decoded.events.length,
    });
    return false;
  }
  commitAuthenticatedRange(
    request,
    observedInputs,
    authenticatedIngress.headers,
    authenticatedIngress.tipBlockHash,
  );
  request.session.disputeReferences = decoded.disputeReferences;
  return true;
};
