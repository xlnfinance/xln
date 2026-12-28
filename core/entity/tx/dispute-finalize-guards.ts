import type { EntityState } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import {
  cloneJBatch,
  editRecoveryBatches,
  filterDeposits,
  supersedeSentBatch,
  type JBatch,
} from '../../jurisdiction/machine/batch';
import { addMessage } from '../frame-events';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import { hashProofBodyStruct } from '../../protocol/dispute/proof-builder';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { ladderHashForPull, routeLegOfRegistrySlot } from '../../protocol/htlc/registry-slot';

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
 * The contract accepts a Source write with or without a dispute, but once this
 * bilateral dispute is final the write changes no payout and only costs gas.
 */
export function scrubSourceHashLadderRegistrationsForCounterparty(
  state: EntityState,
  batch: JBatch,
  counterpartyEntityId: string,
): number {
  const self = state.entityId.toLowerCase();
  const counterparty = counterpartyEntityId.toLowerCase();
  const stackId = getJurisdictionStackId(state.config.jurisdiction);
  const routes = [...(state.crossJurisdictionSwaps?.values() ?? [])].filter(route =>
    route.source.counterpartyEntityId.toLowerCase() === self && route.source.entityId.toLowerCase() === counterparty);
  const before = batch.hashLadderRegistrations.length;
  batch.hashLadderRegistrations = batch.hashLadderRegistrations.filter(registration => {
    const ladderHash = ladderHashForPull(registration);
    return !routes.some(route => routeLegOfRegistrySlot(route, stackId, ladderHash) === 'source');
  });
  return before - batch.hashLadderRegistrations.length;
}

type Deposits = JBatch['reserveToCollateral'];

const peerOfSelf = (self: string, left: string, right: string): string | undefined => {
  const [a, b] = [left.toLowerCase(), right.toLowerCase()];
  return a === self ? b : b === self ? a : undefined;
};

const scrubExpiredCounterDisputes = (
  batch: JBatch,
  state: EntityState,
  requireObservedOnChain = false,
): number => {
  const before = batch.counterDisputes.length;
  batch.counterDisputes = batch.counterDisputes.filter(({ counterentity }) => {
    const account = state.accounts.get(counterentity.toLowerCase());
    if (requireObservedOnChain) {
      if (!account) return true;
      const active = account.activeDispute;
      if (!active) return false;
      if (active.observedOnChain !== true || active.disputeTimeout <= 0) return true;
      return state.timestamp < Number(active.disputeTimeout) * 1000;
    }
    const timeout = account?.activeDispute?.disputeTimeout;
    return timeout !== undefined && state.timestamp < Number(timeout) * 1000;
  });
  return before - batch.counterDisputes.length;
};

/**
 * Scrub collateralToReserve, settlements, and (when `includeDeposits` is true)
 * reserveToCollateral targeting `counterpartyEntityId`. When `maxNonce` is set,
 * only nonce-bound withdrawals/settlements with `op.nonce <= maxNonce` are dropped.
 */
export function scrubSettlementOpsForCounterparty(
  batch: JBatch | null | undefined,
  selfEntityId: string,
  counterpartyEntityId: unknown,
  options: { maxNonce?: number; includeDeposits?: boolean } = {},
): { removed: number; droppedDeposits: Deposits } {
  const droppedDeposits: Deposits = [];
  if (!batch) return { removed: 0, droppedDeposits };
  const self = normalizeCounterpartyId(selfEntityId);
  const counterparty = normalizeCounterpartyId(counterpartyEntityId);
  if (!self || !counterparty) return { removed: 0, droppedDeposits };
  const { maxNonce, includeDeposits = false } = options;
  const matchesNonce = (nonce: number): boolean => maxNonce === undefined || nonce <= maxNonce;
  const c2rBefore = batch.collateralToReserve.length;
  batch.collateralToReserve = batch.collateralToReserve.filter(op =>
    !(normalizeCounterpartyId(op.counterparty) === counterparty && matchesNonce(op.nonce)));
  const settlementsBefore = batch.settlements.length;
  batch.settlements = batch.settlements.filter(op =>
    !(peerOfSelf(self, op.leftEntity, op.rightEntity) === counterparty && matchesNonce(op.nonce)));
  if (includeDeposits) {
    batch.reserveToCollateral = filterDeposits(batch.reserveToCollateral, (op, pair) => {
      const refused = peerOfSelf(self, op.receivingEntity, pair.entity) === counterparty;
      if (refused) droppedDeposits.push({ ...op, pairs: [pair] });
      return !refused;
    });
  }
  const removed = (c2rBefore - batch.collateralToReserve.length)
    + (settlementsBefore - batch.settlements.length)
    + droppedDeposits.length;
  return { removed, droppedDeposits };
}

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

type RefusedBatchPredicate = {
  inDispute: (peer: string | undefined) => boolean;
  settles: (peer: string | undefined, nonce: number) => boolean;
  self: string;
};

const makeRefusedBatchPredicate = (
  state: EntityState,
  requireObservedOnChain = false,
): RefusedBatchPredicate => {
  const self = state.entityId.toLowerCase();
  const inDispute = (peer: string | undefined): boolean => {
    if (peer === undefined) return false;
    const active = state.accounts.get(peer)?.activeDispute;
    return active !== undefined && (!requireObservedOnChain || active.observedOnChain === true);
  };
  const settles = (peer: string | undefined, nonce: number): boolean => {
    if (inDispute(peer)) return false;
    if (peer === undefined) return true;
    const account = state.accounts.get(peer);
    const settled = Math.max(account?.state.jNonce ?? 0, account?.shadow.observedSettledNonce ?? 0);
    return nonce > settled;
  };
  return { inDispute, settles, self };
};

/**
 * Whether the chain refuses by now this settlement, or the deposit that goes with it. Such work waits: a broadcast
 * would take a part out and send the rest alone. Rust `chain_refuses_settlement`.
 */
export const chainRefusesSettlement = (
  state: EntityState,
  counterpartyId: string,
  nonce: number,
  deposit?: { receivingEntityId?: string; counterpartyId: string },
): boolean => {
  const { inDispute, settles, self } = makeRefusedBatchPredicate(state);
  return !settles(counterpartyId, nonce)
    || (deposit !== undefined && inDispute(peerOfSelf(self, deposit.receivingEntityId ?? self, deposit.counterpartyId)));
};

const dropRefusedOpsFromBatch = (
  batch: JBatch,
  state: EntityState,
  pred: RefusedBatchPredicate,
  droppedDeposits: Deposits,
  preserveUnconfirmedCounters = false,
): number => {
  const expiredCounters = scrubExpiredCounterDisputes(batch, state, preserveUnconfirmedCounters);
  const { collateralToReserve, settlements, reserveToCollateral } = batch;
  batch.collateralToReserve = collateralToReserve.filter(op => pred.settles(op.counterparty.toLowerCase(), op.nonce));
  batch.settlements = settlements.filter(op => pred.settles(peerOfSelf(pred.self, op.leftEntity, op.rightEntity), op.nonce));
  batch.reserveToCollateral = filterDeposits(reserveToCollateral, (op, pair) => {
    const refused = pred.inDispute(peerOfSelf(pred.self, op.receivingEntity, pair.entity));
    if (refused) droppedDeposits.push({ ...op, pairs: [pair] });
    return !refused;
  });
  return expiredCounters
    + collateralToReserve.length - batch.collateralToReserve.length
    + settlements.length - batch.settlements.length;
};

/** Pure check: true when a non-quarantined sentBatch holds any op the chain now refuses. */
export const hasRefusedSentBatchOps = (
  state: EntityState,
  jBatchState: EntityState['jBatchState'],
): boolean => {
  const sent = jBatchState?.sentBatch;
  if (!sent || sent.terminalFailure) return false;
  // An in-flight sentBatch may still be mined before a local DisputeStarted
  // placeholder lands on chain, so require observedOnChain === true.
  const pred = makeRefusedBatchPredicate(state, true);
  const nowSec = Math.floor(state.timestamp / 1000);
  if (sent.batch.counterDisputes.some(op => {
    const account = state.accounts.get(op.counterentity.toLowerCase());
    if (!account) return false;
    const active = account.activeDispute;
    return !active || (active.observedOnChain === true && active.disputeTimeout > 0 && nowSec >= active.disputeTimeout);
  })) return true;
  if (sent.batch.collateralToReserve.some(op => !pred.settles(op.counterparty.toLowerCase(), op.nonce))) return true;
  if (sent.batch.settlements.some(op => !pred.settles(peerOfSelf(pred.self, op.leftEntity, op.rightEntity), op.nonce))) return true;
  return sent.batch.reserveToCollateral.some(op =>
    op.pairs.some(pair => pred.inDispute(peerOfSelf(pred.self, op.receivingEntity, pair.entity))));
};

/**
 * Supersede an in-flight sentBatch if any op inside it is now refused by the chain
 * (expired counterDispute, disputed account deposit/settlement, or consumed settlement nonce).
 * Leaves healthy sentBatches and quarantined terminalFailure batches untouched.
 */
export const scrubRefusedSentBatch = (
  env: EntityRuntimeContext,
  state: EntityState,
  jBatchState: NonNullable<EntityState['jBatchState']>,
): number => {
  const sent = jBatchState.sentBatch;
  // Only a chain refusal can supersede a sent batch. Its replacement must
  // respect local disputes too, while preserving unconfirmed counters.
  if (!sent || !hasRefusedSentBatchOps(state, jBatchState)) return 0;
  const pred = makeRefusedBatchPredicate(state);
  const droppedDeposits: Deposits = [];
  const remainingBatch = cloneJBatch(sent.batch);
  const droppedNonDeposits = dropRefusedOpsFromBatch(remainingBatch, state, pred, droppedDeposits, true);
  const dropped = droppedNonDeposits + droppedDeposits.length;
  if (dropped === 0) return 0;
  supersedeSentBatch(jBatchState, remainingBatch);
  releaseSubmittedDeposits(env, state, droppedDeposits);
  addMessage(state, `❌ ${dropped} queued on-chain operation(s) dropped: the chain refuses them now`);
  return dropped;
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
  const pred = makeRefusedBatchPredicate(state);
  const droppedDeposits: Deposits = [];
  const drop = (batch: JBatch): number => dropRefusedOpsFromBatch(batch, state, pred, droppedDeposits);
  let dropped = drop(jBatchState.batch) + editRecoveryBatches(jBatchState, drop);
  dropped += droppedDeposits.length;
  releaseSubmittedDeposits(env, state, droppedDeposits);
  if (dropped > 0) addMessage(state, `❌ ${dropped} queued on-chain operation(s) dropped: the chain refuses them now`);
  scrubRefusedSentBatch(env, state, jBatchState);
};
