import { readAuthenticatedReceiptRange } from '../../receipt-root';
import { isEntityReplicaRelevantToWatcher } from '../../watcher/observe/watcher-replica';
import type { RpcWatcherServices } from './rpc-watcher-types';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types';
import { replacedBlockError } from '../../kernel/failure';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { decodeJEventLog } from '../../j-event-log-decoder';
import { isJEventRelevantToWatcher } from '../../events/event-observation';
import { emptyDisputeReferences, referencesThrough, rememberDisputeReference, type DisputeReferenceState } from '../../events/dispute/reference-state';
import { prepareAuthenticatedWatcherIngress } from '../../rpc-public';
import type { AuthenticatedReceiptRange } from '../../receipt-root';
import type { RpcReceiptBatch } from '../../receipt/reader';
import type { WatcherReceiptBatch } from './rpc-watcher-block-range';

const iface = Depository__factory.createInterface();

type RecoveryRequest = {
  env: RuntimeReplica;
  watcherReplica: JReplica;
  references: DisputeReferenceState;
  fromBlock: number;
  toBlock: number;
  tipBlockHash: string;
  targetFinalized: boolean;
  isCancelled?(): boolean;
  receiptBatch?: WatcherReceiptBatch;
  readRange(from: number, to: number, batch?: RpcReceiptBatch): Promise<AuthenticatedReceiptRange>;
};

/** Entity certification can fsync before the shared cursor/cache. Reauthenticate
 * that gap before publishing a cursor: hash-valid bytes alone cannot prove the
 * start coordinate. Link every page to the next and the final certified anchor;
 * remember only, so a finalized hash-only event cannot stall recovery. */
export const rebuildWatcherDisputeReferences = async (
  request: RecoveryRequest,
): Promise<DisputeReferenceState | null> => {
  const scope = request.receiptBatch?.openRange?.();
  let verified = false;
  try {
    const references = await readLinkedReferences(request, scope?.batch ?? request.receiptBatch);
    verified = references !== null;
    return references;
  } finally {
    if (scope) await scope.settle(verified && !request.isCancelled?.());
  }
};

const readLinkedReferences = async (request: RecoveryRequest, batch?: RpcReceiptBatch) => {
  const references = structuredClone(request.references);
  let parentHash: string | undefined;
  for (let from = request.fromBlock; from <= request.toBlock; from += 256) {
    if (request.isCancelled?.()) return null;
    const to = Math.min(from + 255, request.toBlock);
    const range = await request.readRange(from, to, batch);
    if (request.isCancelled?.()) return null;
    const ingress = prepareAuthenticatedWatcherIngress(
      range,
      parentHash ? { height: from - 1, hash: parentHash, finalized: false } : undefined,
    );
    for (const log of ingress.logs) {
      if (log.address.toLowerCase() !== request.watcherReplica.contracts?.depository?.toLowerCase()) continue;
      const event = decodeJEventLog(log, iface, { ...log, logIndex: log.index }, 'J_REFERENCE_RECOVERY_DECODE');
      if (isJEventRelevantToWatcher(request.env, event, request.watcherReplica))
        rememberDisputeReference(references, event);
    }
    parentHash = ingress.tipBlockHash;
  }
  if (request.fromBlock <= request.toBlock && parentHash !== request.tipBlockHash.toLowerCase()) {
    throw replacedBlockError(
      request.targetFinalized ? 'J_DISPUTE_REFERENCE_ANCHOR_MISMATCH' : null,
      String(request.toBlock),
    );
  }
  return references;
};

const firstActiveStart = (env: RuntimeReplica, watcherReplica: JReplica, target: number): number => {
  const durableHeight = Number(watcherReplica.blockNumber);
  // Only active starts referenced by committed Entity state need eager recovery.
  // Fresh storage anchors have none: zero receipt reads regardless of chain age.
  // Worst case: N = max(0, target - max(durable+1, earliestStart) + 1),
  // P = ceil(N/256): <= 2(N+P) header reads + all transactions' receipts
  // in those N blocks. Chain age before the earliest start adds no reads.
  // Deployment-floor lookup belongs exclusively to lazy, hash-bound refill.
  let fromBlock = target + 1;
  for (const replica of env.state.eReplicas.values()) {
    if (!isEntityReplicaRelevantToWatcher(env, replica, watcherReplica)) continue;
    for (const account of replica.state.accounts.values()) {
      const start = account.activeDispute?.observedBlockNumber;
      if (start !== undefined) fromBlock = Math.min(fromBlock, Math.max(durableHeight + 1, start));
    }
  }
  return fromBlock;
};

export const restoreWatcherReferences = (input: {
  env: RuntimeReplica;
  services: RpcWatcherServices;
  watcherReplica: JReplica;
  target: number;
  anchor: { hash?: string; finalized: boolean };
  safeHead: number;
  isCancelled(): boolean;
}) => {
  const { env, services, watcherReplica, target, anchor, safeHead, isCancelled } = input;
  const fromBlock = firstActiveStart(env, watcherReplica, target);
  if (fromBlock <= target && !anchor.hash) throw new Error(`J_DISPUTE_REFERENCE_ANCHOR_MISSING:${target}`);
  return rebuildWatcherDisputeReferences({
    env, watcherReplica, fromBlock, toBlock: target, tipBlockHash: anchor.hash ?? '', targetFinalized: anchor.finalized,
    isCancelled,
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
};
