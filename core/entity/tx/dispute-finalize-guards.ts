import type { AccountReplica } from '../../types/account';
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

type JBatchState = NonNullable<EntityState['jBatchState']>;
type Deposits = JBatch['reserveToCollateral'];

const lower = (id: string): string => id.toLowerCase();

/** Takes the matching operations out of one queue and returns how many there were. */
const removeOps = <T>(ops: T[], matches: (op: T) => boolean): number => {
  const kept = ops.filter(op => !matches(op));
  const removed = ops.length - kept.length;
  if (removed > 0) ops.splice(0, ops.length, ...kept);
  return removed;
};

const removeOpsAgainst = <T extends { counterentity: string }>(ops: T[], peer: string): number =>
  removeOps(ops, op => lower(op.counterentity) === lower(peer));

export const scrubDisputeFinalizationsForCounterparty = (batch: JBatch, peer: string): number =>
  removeOpsAgainst(batch.disputeFinalizations, peer);

/**
 * Once either party starts an Account dispute, every queued start for that
 * bilateral Account is unmineable because Account reverts E6. Hash-ladder
 * registrations are independent public evidence and MUST remain untouched:
 * their later financial meaning is decided only by a signed Pull and timestamp.
 */
export const scrubDisputeStartsForCounterparty = (batch: JBatch, peer: string): number =>
  removeOpsAgainst(batch.disputeStarts, peer);

/** Remove counter-proof responses that cannot bind to the authoritative start. */
const scrubCounterDisputesForActiveStart = (batch: JBatch, peer: string, initialProofbodyHash: string): number =>
  removeOps(batch.counterDisputes, op =>
    lower(op.counterentity) === lower(peer) && lower(op.initialProofbodyHash) !== lower(initialProofbodyHash));

export const scrubCounterDisputesForCounterparty = (batch: JBatch, peer: string): number =>
  removeOpsAgainst(batch.counterDisputes, peer);

/**
 * An observed counter-proof does not invalidate a strictly better queued
 * bilateral branch. Higher nonce wins; at equal nonce LEFT wins over RIGHT.
 * Exact retries are harmless in an immutable sent batch (and may still own its
 * Hanko ACK), but are redundant in editable/recovery queues.
 */
export const scrubOpsSupersededByObservedCounter = (
  batch: JBatch,
  peer: string,
  observedNonce: number,
  observedProposerIsLeft: boolean,
  observedProofbodyHash: string,
  preserveExact: boolean,
): number => {
  const isSuperseded = (op: JBatch['counterDisputes'][number]): boolean => {
    if (op.counterNonce !== observedNonce) return op.counterNonce < observedNonce;
    if (op.proposerIsLeft !== observedProposerIsLeft) return observedProposerIsLeft;
    return !preserveExact || lower(hashProofBodyStruct(op.counterProofbody)) !== lower(observedProofbodyHash);
  };
  // From now on the chain closes this dispute only with the registered proof.
  return removeOps(batch.disputeFinalizations, op => lower(op.counterentity) === lower(peer)
      && (op.finalNonce !== observedNonce || op.proposerIsLeft !== observedProposerIsLeft))
    + removeOps(batch.counterDisputes, op => lower(op.counterentity) === lower(peer) && isSuperseded(op));
};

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
  return removeOps(batch.hashLadderRegistrations, registration => {
    const ladderHash = ladderHashForPull(registration);
    return routes.some(route => routeLegOfRegistrySlot(route, stackId, ladderHash) === 'source');
  });
}

const peerOfSelf = (self: string, left: string, right: string): string | undefined => {
  const [a, b] = [left.toLowerCase(), right.toLowerCase()];
  return a === self ? b : b === self ? a : undefined;
};

type AccountOpMatch = {
  settles: (peer: string | undefined, nonce: number) => boolean;
  deposits: (peer: string | undefined) => boolean;
};

/** Takes withdrawals, settlements and deposits of matching Accounts out. `removed` counts the deposits too. */
const removeAccountOps = (
  batch: JBatch,
  entityId: string,
  { settles, deposits }: AccountOpMatch,
): { removed: number; droppedDeposits: Deposits } => {
  const self = lower(entityId);
  const droppedDeposits: Deposits = [];
  batch.reserveToCollateral = filterDeposits(batch.reserveToCollateral, (op, pair) => {
    const matches = deposits(peerOfSelf(self, op.receivingEntity, pair.entity));
    if (matches) droppedDeposits.push({ ...op, pairs: [pair] });
    return !matches;
  });
  const removed = droppedDeposits.length
    + removeOps(batch.collateralToReserve, op => settles(lower(op.counterparty), op.nonce))
    + removeOps(batch.settlements, op => settles(peerOfSelf(self, op.leftEntity, op.rightEntity), op.nonce));
  return { removed, droppedDeposits };
};

/** Withdrawals and settlements with this peer up to `maxNonce`; a settled nonce or a finished dispute uses them up. */
export const scrubSettlementOpsForCounterparty = (
  batch: JBatch, entityId: string, counterpartyId: string, maxNonce: number,
): number => removeAccountOps(batch, entityId, {
  settles: (peer, nonce) => peer === lower(counterpartyId) && nonce <= maxNonce,
  deposits: () => false,
}).removed;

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

/** An open dispute with this peer; with `confirmed`, only one that the chain has reported. */
const inDispute = (state: EntityState, peer: string | undefined, confirmed: boolean): boolean => {
  const active = peer === undefined ? undefined : state.accounts.get(peer)?.activeDispute;
  return active !== undefined && (!confirmed || active.observedOnChain === true);
};

/** The highest settlement nonce of the Account that the chain is known to have used, whether or not both sides claimed it. */
export const lastSettledNonce = (account: AccountReplica | undefined): number =>
  Math.max(account?.state.jNonce ?? 0, account?.shadow.observedSettledNonce ?? 0);

const refusedAccountOps = (state: EntityState, confirmed: boolean): AccountOpMatch => ({
  settles: (peer, nonce) => inDispute(state, peer, confirmed)
    || (peer !== undefined && nonce <= lastSettledNonce(state.accounts.get(peer))),
  deposits: peer => inDispute(state, peer, confirmed),
});

/** An answer is refused from T, or without an open dispute. With `confirmed`, only what the chain reported decides. */
const isRefusedCounter = (state: EntityState, counterentity: string, confirmed: boolean): boolean => {
  const account = state.accounts.get(lower(counterentity));
  if (!account && confirmed) return false;
  const active = account?.activeDispute;
  if (!active) return true;
  if (confirmed && (active.observedOnChain !== true || active.disputeTimeout <= 0)) return false;
  return state.timestamp >= Number(active.disputeTimeout) * 1000;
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
  const refused = refusedAccountOps(state, false);
  const self = lower(state.entityId);
  return refused.settles(counterpartyId, nonce)
    || (deposit !== undefined
      && refused.deposits(peerOfSelf(self, deposit.receivingEntityId ?? self, deposit.counterpartyId)));
};

type ChainConfirmation = Readonly<{ confirmedCounters: boolean; confirmedDisputes: boolean }>;

const removeRefusedOps = (
  batch: JBatch,
  state: EntityState,
  { confirmedCounters, confirmedDisputes }: ChainConfirmation,
): ReturnType<typeof removeAccountOps> => {
  const counters = removeOps(
    batch.counterDisputes, ({ counterentity }) => isRefusedCounter(state, counterentity, confirmedCounters),
  );
  const { removed, droppedDeposits } = removeAccountOps(
    batch, state.entityId, refusedAccountOps(state, confirmedDisputes),
  );
  return { removed: counters + removed, droppedDeposits };
};

const scrubRefusedOps = (
  env: EntityRuntimeContext, state: EntityState, confirmation: ChainConfirmation,
) => (batch: JBatch): number => {
  const { removed, droppedDeposits } = removeRefusedOps(batch, state, confirmation);
  releaseSubmittedDeposits(env, state, droppedDeposits);
  return removed;
};

/** Pure check: true when a non-quarantined sentBatch holds any op the chain now refuses. */
export const hasRefusedSentBatchOps = (state: EntityState): boolean => {
  const sent = state.jBatchState?.sentBatch;
  if (!sent || sent.terminalFailure) return false;
  // An in-flight sentBatch may still be mined before a local DisputeStarted
  // placeholder lands on chain, so only confirmed disputes count.
  return removeRefusedOps(
    cloneJBatch(sent.batch), state, { confirmedCounters: true, confirmedDisputes: true },
  ).removed > 0;
};

/**
 * The signed batch can no longer be mined as it is. What `scrub` leaves of it waits to be signed again, apart from the
 * draft: merging both could exceed the contract limits and reject the authoritative event itself.
 */
export const scrubSentBatch = (jBatchState: JBatchState | undefined, scrub: (batch: JBatch) => number): number => {
  if (!jBatchState?.sentBatch) return 0;
  const remaining = cloneJBatch(jBatchState.sentBatch.batch);
  const removed = scrub(remaining);
  if (removed > 0) supersedeSentBatch(jBatchState, remaining);
  return removed;
};

/** Takes operations that the chain has used up out of every batch that waits and, unless it `keepSent`, of the signed one. */
export const scrubAllBatches = (
  { jBatchState }: EntityState,
  keepSent: boolean,
  scrub: (batch: JBatch) => number,
): { removedDraft: number; removedSent: number } => {
  if (!jBatchState) return { removedDraft: 0, removedSent: 0 };
  const removedDraft = scrub(jBatchState.batch) + editRecoveryBatches(jBatchState, scrub);
  return { removedDraft, removedSent: keepSent ? 0 : scrubSentBatch(jBatchState, scrub) };
};

/** A dispute refuses every deposit, withdrawal and settlement of its Account, and every start but the one that opened it. */
export const scrubOpsRefusedByStart = (
  env: EntityRuntimeContext, state: EntityState, batch: JBatch, peer: string, initialProofbodyHash: string,
): number => {
  const ofPeer = (other: string | undefined): boolean => other === lower(peer);
  const { removed, droppedDeposits } = removeAccountOps(batch, state.entityId, { settles: ofPeer, deposits: ofPeer });
  releaseSubmittedDeposits(env, state, droppedDeposits);
  return removed
    + scrubDisputeStartsForCounterparty(batch, peer)
    + scrubCounterDisputesForActiveStart(batch, peer, initialProofbodyHash);
};

const reportRefusedOps = (state: EntityState, dropped: number): void => {
  if (dropped > 0) addMessage(state, `❌ ${dropped} queued on-chain operation(s) dropped: the chain refuses them now`);
};

/**
 * Supersede an in-flight sentBatch if any op inside it is now refused by the chain
 * (expired counterDispute, disputed account deposit/settlement, or consumed settlement nonce).
 * Leaves healthy sentBatches and quarantined terminalFailure batches untouched.
 */
export const scrubRefusedSentBatch = (env: EntityRuntimeContext, state: EntityState): number => {
  // Only a chain refusal can supersede a sent batch. Its replacement must
  // respect local disputes too, while preserving unconfirmed counters.
  if (!hasRefusedSentBatchOps(state)) return 0;
  const dropped = scrubSentBatch(
    state.jBatchState, scrubRefusedOps(env, state, { confirmedCounters: true, confirmedDisputes: false }),
  );
  reportRefusedOps(state, dropped);
  return dropped;
};

/**
 * Take out of every waiting batch what the chain refuses by now. One such operation reverts all that travels with it,
 * on every retry, and a peer can cause it at will: from T an answer is late, an open dispute refuses deposits and
 * settlements of its Account, and a settlement nonce counts once.
 */
export const dropRefusedOps = (env: EntityRuntimeContext, state: EntityState): void => {
  const { removedDraft } = scrubAllBatches(
    state, true, scrubRefusedOps(env, state, { confirmedCounters: false, confirmedDisputes: false }),
  );
  reportRefusedOps(state, removedDraft);
  scrubRefusedSentBatch(env, state);
};
