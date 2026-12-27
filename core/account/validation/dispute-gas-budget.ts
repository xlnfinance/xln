import { summarizeCanonicalProofFootprint } from '../../protocol/dispute/proof-builder';
import { JURISDICTION } from '../../config/constants';
import type { AccountState, AccountTx } from '../../types/account';

/** Admission charge for the pinned stock proof program, not eth_estimateGas.
 * Reserve cold full-width debt writes for EVERY token, regardless of current
 * collateral. The 3M base reserves the contract-permitted 64 KiB starter
 * argument commitment, intrinsic gas and Hanko/dispatch. Charge actual canonical
 * clause splits (including uint256 allowance splits), and calldata/transformer work for every live condition. Financial
 * resolution cannot rely on today's warm slots, reserves or zero-fill branch.
 * Unknown custom programs have no established bound and cannot admit new work.
 */
const ACCOUNT_DISPUTE_GAS_BUDGET = JURISDICTION.PROCESS_BATCH_GAS_LIMIT;
export const disputeGasCharge = (tokens: number, conditions: number, clauses: number): number =>
  3_000_000 + 200_000 * tokens + 10_000 * conditions + (50_000 + 4_000 * tokens) * clauses;

/**
 * Conservative O(1) upper bound when no subcontracts exist: each lock/offer/pull
 * contributes at most one canonical batch even under uint256 allowance splits
 * (chunks are non-empty, so batches <= locks + swapOffers + pulls). Never use
 * ceil(size/maxItems) here because large uint256 amounts force single-item splits.
 */
const stockFootprintUpperBound = (
  state: AccountState,
  additionalTokens = 0,
  additionalConditions = 0,
): number | undefined => {
  if ((state.subcontracts?.size ?? 0) > 0) return undefined;
  const tokens = state.deltas.size + additionalTokens;
  const conditions =
    state.locks.size + state.swapOffers.size + (state.pulls?.size ?? 0) + additionalConditions;
  return disputeGasCharge(tokens, conditions, conditions);
};

export const accountDisputeGasCharge = (
  state: AccountState,
  additionalTokens = 0,
  additionalConditions = 0,
): number => {
  const upperBound = stockFootprintUpperBound(state, additionalTokens, additionalConditions);
  if (upperBound !== undefined && upperBound <= ACCOUNT_DISPUTE_GAS_BUDGET) return upperBound;
  const footprint = summarizeCanonicalProofFootprint(state);
  // Only the typed stock program is bounded. A user-supplied address or an
  // opaque encoded program remains unbounded, even with a savings-like id.
  if (footprint.hasOpaqueSubcontract) return Number.MAX_SAFE_INTEGER;
  return disputeGasCharge(
    state.deltas.size + additionalTokens,
    state.locks.size + footprint.sameJSwaps + (state.pulls?.size ?? 0) + footprint.savings * 2 + additionalConditions,
    footprint.batches + additionalConditions,
  );
};

/** Chain observations and exits remain executable for previously signed states.
 * The exception never admits another lock, offer, payment or borrowing request.
 * A resolved obligation may not increase the prepaid stock-program footprint.
 */
const disputeGasResolving = (tx: AccountTx): boolean =>
  tx.type === 'htlc_resolve' ||
  tx.type === 'swap_resolve' ||
  tx.type === 'swap_cancel_request' ||
  tx.type === 'cross_pull_close' ||
  tx.type === 'settle_transition' ||
  tx.type === 'lending_repay' ||
  tx.type === 'lending_close_request' ||
  tx.type === 'lending_close_payout';

/** Only grandfathered resolution and idempotent token admission compare the old
 * footprint. New work is judged solely by its full post-transition proof charge.
 * Do not build the same proof before mutation when that value cannot be used.
 */
export const previousDisputeGasCharge = (state: AccountState, tx: AccountTx): number | undefined =>
  tx.type === 'add_delta' || disputeGasResolving(tx) ? accountDisputeGasCharge(state) : undefined;

export const disputeGasAdmissionError = (
  before: number | undefined,
  after: number,
  tx: AccountTx,
): string | undefined => {
  if (after <= ACCOUNT_DISPUTE_GAS_BUDGET || tx.type === 'j_event_claim') return undefined;
  // Re-adding an existing row is idempotent; a genuinely new row raises the
  // charge. Unknown custom programs use a sentinel, not a comparable charge.
  const resolving = disputeGasResolving(tx);
  if (tx.type === 'add_delta' || resolving) {
    if (before === undefined) throw new Error('ACCOUNT_DISPUTE_PREVIOUS_CHARGE_REQUIRED');
    if (tx.type === 'add_delta' && after === before && after < Number.MAX_SAFE_INTEGER) return undefined;
    if (resolving && after <= before) return undefined;
  }
  return `ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:${after}/${ACCOUNT_DISPUTE_GAS_BUDGET}`;
};
