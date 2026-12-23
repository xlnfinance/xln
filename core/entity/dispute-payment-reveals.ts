import { batchAddRevealSecret, initJBatch } from '../jurisdiction/machine/batch';
import type { ProofBodyStruct } from '../protocol/dispute/proof-body';
import { hashHtlcSecret } from '../protocol/htlc/utils';
import { toUnixMs, unixMsToUnixSFloor } from '../protocol/units';
import { decodeCanonicalDeltaBatch } from './dispute-arguments';
import { addMessage } from './frame-events';
import type { EntityState, PaybookEntry } from './types';

type ReadPaybookEntry = (hashlock: string) => PaybookEntry | undefined;

/**
 * Preimages known for unrevealed `Payment` hashlocks in `body` whose on-chain reveal window is still open.
 *
 * Counterexample: publishing every secret ever learned from one counterparty lets unrelated completed routes
 * fill the batches that this dispute needs. The body names the hashlocks; the paybook only answers for them.
 */
export const collectKnownProofBodyPaymentRevealSecrets = (
  body: ProofBodyStruct,
  readEntry: ReadPaybookEntry,
  counterpartyEntityId: string,
  clauseEvaluator: string,
  nowSec: number,
): string[] => {
  const evaluator = clauseEvaluator.toLowerCase();
  const counterparty = counterpartyEntityId.toLowerCase();
  const secrets = new Set<string>();
  for (const clause of body.transformers) {
    if (String(clause.transformerAddress).toLowerCase() !== evaluator) continue;
    const batch = decodeCanonicalDeltaBatch(clause.encodedBatch, 'dispute.payment_reveals');
    for (const payment of batch.payment as readonly { revealedUntilTimestamp: bigint; hash: string }[]) {
      if (BigInt(payment.revealedUntilTimestamp) < BigInt(nowSec)) continue;
      const hashlock = payment.hash.toLowerCase();
      const entry = readEntry(hashlock);
      if (!entry?.secret || entry.revealedOnChain || hashHtlcSecret(entry.secret) !== hashlock) continue;
      if (![entry.inboundEntity, entry.outboundEntity].some(id => id?.toLowerCase() === counterparty)) continue;
      secrets.add(entry.secret);
    }
  }
  return [...secrets];
};

/** Queue every reveal that a disputed body still needs and return how many are new. The caller asks for the broadcast. */
export const queueKnownProofBodyPaymentReveals = (
  state: EntityState,
  counterpartyId: string,
  body: ProofBodyStruct,
  clauseEvaluator: string,
  readEntry: ReadPaybookEntry = hashlock => state.paybook.entries.get(hashlock),
): number => {
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(state.timestamp || 0)));
  const secrets = collectKnownProofBodyPaymentRevealSecrets(body, readEntry, counterpartyId, clauseEvaluator, nowSec);
  if (secrets.length === 0) return 0;
  const jBatchState = (state.jBatchState ??= initJBatch());
  const before = jBatchState.batch.revealSecrets.length;
  for (const secret of secrets) batchAddRevealSecret(jBatchState, clauseEvaluator, secret);
  const added = jBatchState.batch.revealSecrets.length - before;
  if (added > 0) {
    addMessage(state, `🔓 Queued ${added} immediate payment reveal(s) for disputed ${counterpartyId.slice(-4)}`);
  }
  return added;
};
