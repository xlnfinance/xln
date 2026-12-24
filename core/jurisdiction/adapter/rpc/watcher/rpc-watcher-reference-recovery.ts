import { Depository__factory } from '../../../../../jurisdictions/typechain-types';
import { replacedBlockError } from '../../../../protocol/errors/j-adapter-failure';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { decodeJEventLog } from '../../../machine/events/log-decoder';
import { isJEventRelevantToWatcher } from '../../events/event-observation';
import { rememberDisputeReference, type DisputeReferenceState } from '../../../../protocol/dispute/reference-state';
import { prepareAuthenticatedWatcherIngress, resolveWatcherPollToBlock } from '../../rpc-public';
import { nextWatcherPollWindow } from '../../watcher/observe/watcher-poll-policy';
import type { AuthenticatedReceiptRange } from '../../receipt-root';

const iface = Depository__factory.createInterface();

type RecoveryRequest = {
  env: RuntimeReplica;
  watcherReplica: JReplica;
  references: DisputeReferenceState;
  maxBlocksPerPoll: number;
  fromBlock: number;
  toBlock: number;
  tipBlockHash: string;
  targetFinalized: boolean;
  isCancelled?(): boolean;
  readRange(from: number, to: number): Promise<AuthenticatedReceiptRange>;
};

/** Entity certification can fsync before the shared cursor/cache. Reauthenticate
 * that gap before publishing a cursor: hash-valid bytes alone cannot prove the
 * start coordinate. Link every page to the next and the final certified anchor;
 * remember only, so a finalized hash-only event cannot stall recovery. */
export const rebuildWatcherDisputeReferences = async (request: RecoveryRequest): Promise<DisputeReferenceState | null> => {
  const references = structuredClone(request.references);
  let parentHash: string | undefined;
  let window = request.maxBlocksPerPoll;
  for (let from = request.fromBlock; from <= request.toBlock;) {
    if (request.isCancelled?.()) return null;
    const to = resolveWatcherPollToBlock(from, request.toBlock, window);
    const range = await request.readRange(from, to);
    if (request.isCancelled?.()) return null;
    const ingress = prepareAuthenticatedWatcherIngress(range, parentHash
      ? { height: from - 1, hash: parentHash, finalized: false } : undefined);
    for (const log of ingress.logs) {
      if (log.address.toLowerCase() !== request.watcherReplica.contracts?.depository?.toLowerCase()) continue;
      const event = decodeJEventLog(log, iface, { ...log, logIndex: log.index }, 'J_REFERENCE_RECOVERY_DECODE');
      if (isJEventRelevantToWatcher(request.env, event, request.watcherReplica)) rememberDisputeReference(references, event);
    }
    parentHash = ingress.tipBlockHash;
    const through = ingress.headers.at(-1)?.jHeight ?? to;
    if (through < to) window = nextWatcherPollWindow(through - from + 1, true);
    from = through + 1;
  }
  if (request.fromBlock <= request.toBlock && parentHash !== request.tipBlockHash.toLowerCase()) {
    throw replacedBlockError(
      request.targetFinalized ? 'J_DISPUTE_REFERENCE_ANCHOR_MISMATCH' : null,
      String(request.toBlock),
    );
  }
  return references;
};
