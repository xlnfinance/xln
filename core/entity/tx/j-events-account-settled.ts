import { addMessage } from '../frame-events';
import { formatTokenAmount } from '../../account/financial-utils';
import { getKnownTokenIds } from '../../account/utils';
import { requireCanonicalJurisdictionEvents } from '../../jurisdiction/machine/events/event-normalization';
import { createStructuredLogger, shortId } from '../../support/logger';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import { scrubAllBatches, scrubSettlementOpsForCounterparty } from './dispute-finalize-guards';
import { queueLocalJBatchBroadcast } from './j-events-batch';
import type { JurisdictionEvent } from '../../types/jurisdiction-events';
import type { FinalizedJEventContext } from './j-events';

const jEventLog = createStructuredLogger('j.event');

// A certified frame event in both engines, so it must be total. EP share
// releases auto-register token ids beyond the static catalog, and anyone can
// settle such a token into an Account with a hub; getTokenInfo then threw
// TOKEN_METADATA_UNAVAILABLE and halted that hub. Unknown ids use the RESERVE
// wording. Parity: format_observed_collateral (entity-kernel ingress.rs).
const formatObservedCollateral = (tokenId: number, amount: bigint): string =>
  getKnownTokenIds().includes(tokenId)
    ? formatTokenAmount(tokenId, amount)
    : `${amount} raw units of token #${tokenId}`;

const retireSettledBatchOps = (
  { newState, ownSentBatchWillAck, outputs }: FinalizedJEventContext,
  counterpartyId: string,
  settledNonce: number,
): void => {
  if (!Number.isSafeInteger(settledNonce) || settledNonce <= 0) return;
  const { removedDraft, removedSent } = scrubAllBatches(newState, ownSentBatchWillAck, batch =>
    scrubSettlementOpsForCounterparty(batch, newState.entityId, counterpartyId, settledNonce));
  if (removedSent > 0) queueLocalJBatchBroadcast(newState, outputs);
  const removed = removedDraft + removedSent;
  if (removed > 0) {
    addMessage(
      newState,
      `🧹 Removed ${removed} stale settlement op(s) for ${counterpartyId.slice(-4)} (<= nonce ${settledNonce})`,
    );
  }
};

/**
 * Observing settlement never mutates Account deltas directly. It updates the
 * local reserve and queues a normalized bilateral claim for Account consensus.
 */
export const applyAccountSettledJEvent = (
  context: FinalizedJEventContext,
  event: Extract<JurisdictionEvent, { type: 'AccountSettled' }>,
): void => {
  const { newState, blockNumber, accountTxs, dirtyAccounts, candidateEffects } = context;
  const { entityId } = newState;
  const { leftEntity, rightEntity, tokenId, leftReserve, rightReserve, collateral, nonce } = event.data;
  const isLeft = entityId.toLowerCase() === leftEntity.toLowerCase();
  if (!isLeft && entityId.toLowerCase() !== rightEntity.toLowerCase()) {
    jEventLog.warn('account_settled.wrong_entity', {
      entity: shortId(entityId), left: shortId(leftEntity), right: shortId(rightEntity),
    });
    return;
  }
  const counterpartyId = isLeft ? rightEntity : leftEntity;
  newState.reserves.set(tokenId, BigInt(isLeft ? leftReserve : rightReserve));
  const visible = newState.accounts.get(counterpartyId);
  if (!visible) {
    jEventLog.warn('account_settled.account_missing', { counterparty: shortId(counterpartyId) });
    return;
  }
  retireSettledBatchOps(context, counterpartyId, Number(nonce));
  // A persisted dispute_preparing Account has no return-to-active transition:
  // the sole empty-result return happens atomically inside the initial prepare
  // EntityTx, before another certified J range can interleave. Preserve claims
  // already frozen by that EntityTx, but never append attacker-fillable work
  // while the peer ACK lane is closed. Entity reserve finality above remains
  // unconditional; terminal on-chain dispute finality owns Account economics.
  if (visible.status !== 'active') {
    addMessage(
      newState,
      `⚖️ OBSERVED: non-active Account ${counterpartyId.slice(-4)} reserve updated; ` +
      `bilateral claim suppressed (${visible.status})`,
    );
    return;
  }
  const account = getEntityAccountForWrite(newState.accounts, counterpartyId);
  if (!account) throw new Error(`ACCOUNT_SETTLED_WRITE_ACCOUNT_MISSING:${counterpartyId}`);
  dirtyAccounts.add(counterpartyId.toLowerCase());
  const observedNonce = Number(nonce);
  if (Number.isSafeInteger(observedNonce) && observedNonce > 0) {
    applyEntityAccountEnvelopeUpdate(context.env, counterpartyId, account, {
      type: 'recordObservedSettledNonce',
      nonce: observedNonce,
    });
  }
  account.state.lastFinalizedJHeight ??= 0;
  accountTxs.push({
    accountId: counterpartyId,
    tx: {
      type: 'j_event_claim',
      data: {
        jHeight: blockNumber,
        jBlockHash: event.blockHash || '',
        events: structuredClone(requireCanonicalJurisdictionEvents([event])),
      },
    },
  });
  candidateEffects.push({
    kind: 'debug',
    payload: {
      level: 'info',
      code: 'REB_STEP',
      step: 4,
      status: 'ok',
      event: 'j_event_claim_queued',
      entityId,
      counterpartyId,
      tokenId,
      jHeight: blockNumber,
    },
  });
  addMessage(
    newState,
    `⚖️ OBSERVED: ${counterpartyId.slice(-4)} | ` +
    `coll=${formatObservedCollateral(tokenId, BigInt(collateral))} | j-block ${blockNumber} (awaiting 2-of-2)`,
  );
};
