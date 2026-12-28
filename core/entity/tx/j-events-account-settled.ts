import { haltRuntimeFailure } from "../../protocol/errors/failure-taxonomy";

import type { EntityCandidateEffect, EntityState } from '../types';
import type { AccountReplica } from '../../types/account';
import { addMessage } from '../frame-events';
import { formatTokenAmount } from '../../account/financial-utils';
import { getKnownTokenIds } from '../../account/utils';
import { requireCanonicalJurisdictionEvents } from '../../jurisdiction/machine/events/event-normalization';
import { createStructuredLogger, shortId } from '../../support/logger';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import { cloneJBatch, editRecoveryBatches, supersedeSentBatch } from '../../jurisdiction/machine/batch';
import { scrubSettlementOpsForCounterparty } from './dispute-finalize-guards';
import { queueLocalJBatchBroadcast } from './j-events-batch';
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
    : `${amount.toString()} raw units of token #${tokenId}`;

const applyObservedReserve = (
  state: EntityState,
  tokenId: number,
  ownReserve: unknown,
  counterpartyId: string,
): void => {
  if (ownReserve !== undefined && ownReserve !== null) {
    state.reserves.set(tokenId, BigInt(ownReserve as string | number | bigint));
    return;
  }
  jEventLog.warn('account_settled.reserve_missing', {
    counterparty: shortId(counterpartyId),
    tokenId,
  });
};

const suppressNonActiveAccountClaim = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
): boolean => {
  const status = account.status ?? 'active';
  if (status === 'active') return false;
  addMessage(
    state,
    `⚖️ OBSERVED: non-active Account ${counterpartyId.slice(-4)} reserve updated; ` +
      `bilateral claim suppressed (${status})`,
  );
  return true;
};

const retireSettledBatchOps = (
  state: EntityState,
  counterpartyId: string,
  settledNonce: number,
  ownSentBatchWillAck: boolean,
  outputs: FinalizedJEventContext['outputs'],
): void => {
  const jBatchState = state.jBatchState;
  if (!jBatchState || !Number.isSafeInteger(settledNonce) || settledNonce <= 0) return;
  const scrub = (batch: Parameters<typeof scrubSettlementOpsForCounterparty>[0]): number =>
    scrubSettlementOpsForCounterparty(batch, state.entityId, counterpartyId, { maxNonce: settledNonce }).removed;
  const removedDraft = scrub(jBatchState.batch) + editRecoveryBatches(jBatchState, scrub);
  let removedSent = 0;
  if (!ownSentBatchWillAck && jBatchState.sentBatch) {
    const remainingBatch = cloneJBatch(jBatchState.sentBatch.batch);
    removedSent = scrub(remainingBatch);
    if (removedSent > 0) {
      supersedeSentBatch(jBatchState, remainingBatch);
      queueLocalJBatchBroadcast(state, outputs);
    }
  }
  const removed = removedDraft + removedSent;
  if (removed > 0) {
    addMessage(
      state,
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
  candidateEffects: EntityCandidateEffect[],
  ownSentBatchWillAck = false,
): void => {
  const { entityState, newState, event, blockNumber, accountTxs, dirtyAccounts, outputs } = context;
  if (event.type !== 'AccountSettled') {
    throw haltRuntimeFailure("J_EVENT_ACCOUNT_SETTLED_ROUTE_MISMATCH", `J_EVENT_ACCOUNT_SETTLED_ROUTE_MISMATCH:${event.type}`);
  }
  const { leftEntity, rightEntity, tokenId, leftReserve, rightReserve, collateral, nonce } = event.data;
  const tokenIdNum = Number(tokenId);
  const myEntityId = entityState.entityId.toLowerCase();
  const leftId = String(leftEntity).toLowerCase();
  const rightId = String(rightEntity).toLowerCase();
  const myIsLeft = myEntityId === leftId;
  if (!myIsLeft && myEntityId !== rightId) {
    jEventLog.warn('account_settled.wrong_entity', { entity: shortId(entityState.entityId), left: shortId(leftId), right: shortId(rightId) });
    return;
  }
  const counterpartyId = String(myIsLeft ? rightEntity : leftEntity);
  const ownReserve = myIsLeft ? leftReserve : rightReserve;
  applyObservedReserve(newState, tokenIdNum, ownReserve, counterpartyId);
  const visible = newState.accounts.get(counterpartyId);
  if (!visible) {
    jEventLog.warn('account_settled.account_missing', {
      counterparty: shortId(counterpartyId),
    });
    return;
  }
  retireSettledBatchOps(newState, counterpartyId, Number(nonce), ownSentBatchWillAck, outputs);
  // A persisted dispute_preparing Account has no return-to-active transition:
  // the sole empty-result return happens atomically inside the initial prepare
  // EntityTx, before another certified J range can interleave. Preserve claims
  // already frozen by that EntityTx, but never append attacker-fillable work
  // while the peer ACK lane is closed. Entity reserve finality above remains
  // unconditional; terminal on-chain dispute finality owns Account economics.
  if (suppressNonActiveAccountClaim(newState, visible, counterpartyId)) return;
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

  const normalized = requireCanonicalJurisdictionEvents([event]);
  const jHeight = event.blockNumber ?? blockNumber;
  const jBlockHash = event.blockHash || '';
  accountTxs.push({
    accountId: counterpartyId,
    tx: {
      type: 'j_event_claim',
      data: {
        jHeight,
        jBlockHash,
        events: structuredClone(normalized),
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
      entityId: entityState.entityId,
      counterpartyId,
      tokenId: tokenIdNum,
      jHeight,
    },
  });
  const collateralDisplay = formatObservedCollateral(
    tokenIdNum,
    BigInt(collateral as string | number | bigint),
  );
  addMessage(
    newState,
    `⚖️ OBSERVED: ${counterpartyId.slice(-4)} | ` +
    `coll=${collateralDisplay} | j-block ${blockNumber} (awaiting 2-of-2)`,
  );
};
