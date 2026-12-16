import type { EntityState } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import { editRecoveryBatches, filterDeposits, type JBatch } from '../../jurisdiction/machine/batch';
import { addMessage } from '../frame-events';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import { hashProofBodyStruct } from '../../protocol/dispute/proof-builder';

const normalizeCounterpartyId = (value: unknown): string => String(value || '').trim().toLowerCase();

export function scrubDisputeFinalizationsForCounterparty(
  batch: JBatch | null | undefined,
  counterpartyEntityId: unknown,
): number {
  if (!batch || !Array.isArray(batch.disputeFinalizations) || batch.disputeFinalizations.length === 0) {
    return 0;
  }
  const counterpartyId = normalizeCounterpartyId(counterpartyEntityId);
  if (!counterpartyId) return 0;
  const before = batch.disputeFinalizations.length;
  batch.disputeFinalizations = batch.disputeFinalizations.filter(
    (entry) => normalizeCounterpartyId(entry?.counterentity) !== counterpartyId,
  );
  return before - batch.disputeFinalizations.length;
}

/**
 * Once either party starts an Account dispute, every queued start for that
 * bilateral Account is unmineable because Account reverts E6. Hash-ladder
 * registrations are independent public evidence and MUST remain untouched:
 * their later financial meaning is decided only by a signed Pull and timestamp.
 */
export function scrubDisputeStartsForCounterparty(
  batch: JBatch | null | undefined,
  counterpartyEntityId: unknown,
): number {
  if (!batch) return 0;
  const counterpartyId = normalizeCounterpartyId(counterpartyEntityId);
  if (!counterpartyId) return 0;
  const startsBefore = batch.disputeStarts.length;
  batch.disputeStarts = batch.disputeStarts.filter(
    start => normalizeCounterpartyId(start.counterentity) !== counterpartyId,
  );
  return startsBefore - batch.disputeStarts.length;
}

/** Remove counter-proof responses that cannot bind to the authoritative start. */
export function scrubCounterDisputesForActiveStart(
  batch: JBatch | null | undefined,
  counterpartyEntityId: unknown,
  activeInitialProofbodyHash: unknown,
): number {
  if (!batch) return 0;
  const counterpartyId = normalizeCounterpartyId(counterpartyEntityId);
  const initialHash = String(activeInitialProofbodyHash || '').toLowerCase();
  const before = batch.counterDisputes.length;
  batch.counterDisputes = batch.counterDisputes.filter(item => !(
    normalizeCounterpartyId(item.counterentity) === counterpartyId
    && item.initialProofbodyHash.toLowerCase() !== initialHash
  ));
  return before - batch.counterDisputes.length;
}

export function scrubCounterDisputesForCounterparty(
  batch: JBatch | null | undefined,
  counterpartyEntityId: unknown,
): number {
  if (!batch) return 0;
  const counterpartyId = normalizeCounterpartyId(counterpartyEntityId);
  const before = batch.counterDisputes.length;
  batch.counterDisputes = batch.counterDisputes.filter(
    item => normalizeCounterpartyId(item.counterentity) !== counterpartyId,
  );
  return before - batch.counterDisputes.length;
}

/**
 * An observed counter-proof does not invalidate a strictly better queued
 * bilateral branch. Higher nonce wins; at equal nonce LEFT wins over RIGHT.
 * Exact retries are harmless in an immutable sent batch (and may still own its
 * Hanko ACK), but are redundant in editable/recovery queues.
 */
export function scrubOpsSupersededByObservedCounter(
  batch: JBatch | null | undefined,
  counterpartyEntityId: unknown,
  observedNonce: number,
  observedProposerIsLeft: boolean,
  observedProofbodyHash: string,
  preserveExact: boolean,
): number {
  if (!batch) return 0;
  const counterpartyId = normalizeCounterpartyId(counterpartyEntityId);
  const observedHash = observedProofbodyHash.toLowerCase();
  const before = batch.counterDisputes.length + batch.disputeFinalizations.length;
  // From now on the chain closes this dispute only with the registered proof.
  batch.disputeFinalizations = batch.disputeFinalizations.filter(item =>
    normalizeCounterpartyId(item.counterentity) !== counterpartyId
    || (item.finalNonce === observedNonce && item.proposerIsLeft === observedProposerIsLeft));
  batch.counterDisputes = batch.counterDisputes.filter(item => {
    if (normalizeCounterpartyId(item.counterentity) !== counterpartyId) return true;
    if (item.counterNonce > observedNonce) return true;
    if (item.counterNonce < observedNonce) return false;
    if (item.proposerIsLeft !== observedProposerIsLeft) {
      return item.proposerIsLeft && !observedProposerIsLeft;
    }
    const exact = hashProofBodyStruct(item.counterProofbody).toLowerCase() === observedHash;
    return preserveExact && exact;
  });
  return before - batch.counterDisputes.length - batch.disputeFinalizations.length;
}

/**
 * A first Source write is admitted only while this bilateral dispute is
 * active. Once finality clears the Account clock, retrying an unmined Source
 * registration can only revert and poison its whole Entity batch. Target
 * evidence is intentionally preserved because its replaceable slot remains a
 * useful public observation independent of this finished clock.
 */
export function scrubSourceHashLadderRegistrationsForCounterparty(
  batch: JBatch | null | undefined,
  counterpartyEntityId: unknown,
): number {
  if (!batch) return 0;
  const counterpartyId = normalizeCounterpartyId(counterpartyEntityId);
  if (!counterpartyId) return 0;
  const before = batch.hashLadderRegistrations.length;
  batch.hashLadderRegistrations = batch.hashLadderRegistrations.filter(
    registration => !(
      registration.targetRole === false
      && normalizeCounterpartyId(registration.counterpartyEntity) === counterpartyId
    ),
  );
  return before - batch.hashLadderRegistrations.length;
}

type Deposits = JBatch['reserveToCollateral'];

/** The operations left the queue, so the Hub may serve these requests again. */
export const releaseSubmittedDeposits = (env: EntityRuntimeContext, state: EntityState, deposits: Deposits): void => {
  for (const { tokenId, pairs } of deposits) {
    for (const pair of pairs) {
      const accountId = pair.entity.toLowerCase();
      const account = getEntityAccountForWrite(state.accounts, accountId);
      if (account) applyEntityAccountEnvelopeUpdate(env, accountId, account, { type: 'setRebalanceSubmittedAt', tokenId });
    }
  }
};

/**
 * Take out of every waiting batch what the chain refuses by now. One such operation reverts all that travels with it,
 * on every retry, and a peer can cause it at will: from T an answer is late, an open dispute refuses deposits and
 * settlements of its Account, and a settlement nonce counts once.
 */
export const dropRefusedOps = (
  env: EntityRuntimeContext,
  state: EntityState,
  jBatchState: NonNullable<EntityState['jBatchState']>,
): void => {
  const self = state.entityId.toLowerCase();
  const peerOf = (left: string, right: string): string | undefined => {
    const [a, b] = [left.toLowerCase(), right.toLowerCase()];
    return a === self ? b : b === self ? a : undefined;
  };
  const inDispute = (peer: string | undefined): boolean =>
    peer !== undefined && state.accounts.get(peer)?.activeDispute !== undefined;
  const settles = (peer: string | undefined, nonce: number): boolean =>
    !inDispute(peer) && (peer === undefined || nonce > (state.accounts.get(peer)?.state.jNonce ?? 0));
  const droppedDeposits: Deposits = [];
  const drop = (batch: JBatch): number => {
    const { counterDisputes, collateralToReserve, settlements, reserveToCollateral } = batch;
    batch.counterDisputes = counterDisputes.filter(({ counterentity }) => {
      const timeout = state.accounts.get(counterentity.toLowerCase())?.activeDispute?.disputeTimeout;
      return timeout !== undefined && state.timestamp < Number(timeout) * 1000;
    });
    batch.collateralToReserve = collateralToReserve.filter(op => settles(op.counterparty.toLowerCase(), op.nonce));
    batch.settlements = settlements.filter(op => settles(peerOf(op.leftEntity, op.rightEntity), op.nonce));
    batch.reserveToCollateral = filterDeposits(reserveToCollateral, (op, pair) => {
      const refused = inDispute(peerOf(op.receivingEntity, pair.entity));
      if (refused) droppedDeposits.push({ ...op, pairs: [pair] });
      return !refused;
    });
    return counterDisputes.length - batch.counterDisputes.length
      + collateralToReserve.length - batch.collateralToReserve.length
      + settlements.length - batch.settlements.length;
  };
  const dropped = drop(jBatchState.batch) + editRecoveryBatches(jBatchState, drop)
    + droppedDeposits.length;
  releaseSubmittedDeposits(env, state, droppedDeposits);
  if (dropped > 0) addMessage(state, `❌ ${dropped} queued on-chain operation(s) dropped: the chain refuses them now`);
};
