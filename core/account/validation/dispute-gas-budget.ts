import { summarizeCanonicalProofFootprint } from '../../protocol/dispute/proof-builder';
import { BLOCKCHAIN } from '../../config/constants';
import type { AccountState, AccountTx } from '../../types/account';

const ACCOUNT_DISPUTE_GAS_BUDGET = BLOCKCHAIN.PROCESS_BATCH_GAS_LIMIT;
export const disputeGasCharge = (tokens: number, conditions: number, clauses: number): number =>
  3_000_000 + 200_000 * tokens + 10_000 * conditions + (50_000 + 4_000 * tokens) * clauses;

export const accountDisputeGasCharge = (
  state: AccountState,
  additionalTokens = 0,
  additionalConditions = 0,
): number => {
  const footprint = summarizeCanonicalProofFootprint(state);
  if (footprint.hasOpaqueSubcontract) return Number.MAX_SAFE_INTEGER;
  return disputeGasCharge(
    state.deltas.size + additionalTokens,
    state.locks.size + footprint.sameJSwaps + (state.pulls?.size ?? 0) + footprint.savings * 2 + additionalConditions,
    footprint.batches + additionalConditions,
  );
};

const disputeGasResolving = (tx: AccountTx): boolean =>
  tx.type === 'htlc_resolve' ||
  tx.type === 'swap_resolve' ||
  tx.type === 'swap_cancel_request' ||
  tx.type === 'cross_pull_close' ||
  tx.type === 'settle_transition' ||
  tx.type === 'lending_repay' ||
  tx.type === 'lending_close_request' ||
  tx.type === 'lending_close_payout';

export const previousDisputeGasCharge = (state: AccountState, tx: AccountTx): number | undefined =>
  tx.type === 'add_delta' || disputeGasResolving(tx) ? accountDisputeGasCharge(state) : undefined;

export const disputeGasAdmissionError = (
  before: number | undefined,
  after: number,
  tx: AccountTx,
): string | undefined => {
  if (tx.type === 'j_event_claim') return undefined;
  if (typeof after !== 'number' || !Number.isFinite(after) || after < 0) {
    return `ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:${String(after)}/${ACCOUNT_DISPUTE_GAS_BUDGET}`;
  }
  if (after <= ACCOUNT_DISPUTE_GAS_BUDGET) return undefined;
  const resolving = disputeGasResolving(tx);
  if (tx.type === 'add_delta' || resolving) {
    if (before === undefined) throw new Error('ACCOUNT_DISPUTE_PREVIOUS_CHARGE_REQUIRED');
    if (typeof before !== 'number' || !Number.isFinite(before) || before < 0) {
      return `ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:${after}/${ACCOUNT_DISPUTE_GAS_BUDGET}`;
    }
    if (tx.type === 'add_delta' && after === before && after < Number.MAX_SAFE_INTEGER) return undefined;
    if (resolving && after <= before) return undefined;
  }
  return `ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:${after}/${ACCOUNT_DISPUTE_GAS_BUDGET}`;
};

export const disputeGasOpeningDeferred = (tx: AccountTx, message: string): boolean =>
  (tx.type === 'cross_pull_lock' || (tx.type === 'swap_offer' && !!tx.data.crossJurisdiction)) &&
  message.startsWith('ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:');
