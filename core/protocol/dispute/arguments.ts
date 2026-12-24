import { ethers } from 'ethers';
import type { AccountReplica, AccountTx, SwapOffer } from '../../types/account';
import { asOfferId, type OfferId } from '../../books/swap/swap-keys';
import { sortTransformerEntries } from '../transform/transformer-ordering';
import { buildCanonicalProofBatches } from './proof-builder';
import {
  sanitizeOptionalDisputeArgument,
  J_BATCH_CONTRACT_LIMITS,
  type OptionalDisputeArgumentWarning,
} from '../../jurisdiction/machine/batch';
export type DisputeArgumentSide = 'left' | 'right';

export type SwapFillArg = Readonly<{
  give: bigint;
  want: bigint;
}>;

export type DisputeArgumentPlan = Readonly<{
  leftSwapOfferIds: readonly string[];
  rightSwapOfferIds: readonly string[];
}>;

const ZERO_SWAP_FILL: SwapFillArg = { give: 0n, want: 0n };

const CLAUSE_EVALUATOR_ARGS_ABI_TYPE = 'tuple(tuple(uint256 give, uint256 want)[] swapFills)';

// Dispute arguments carry only exact same-jurisdiction swap fills. Payments and
// cross-j pulls settle from the Depository reveal registries, so no dispute
// calldata may assert them. Keep this tuple in byte parity with
// ClauseEvaluator.Arguments — the dispute ABI gate rejects drift.
export const encodeClauseEvaluatorArgs = (swapFills: readonly SwapFillArg[]): string =>
  ethers.AbiCoder.defaultAbiCoder().encode(
    [CLAUSE_EVALUATOR_ARGS_ABI_TYPE],
    [{ swapFills: swapFills.map(fill => ({ give: fill.give, want: fill.want })) }],
  );

export const wrapTransformerArgs = (args: string[]): string => {
  if (args.length < 1 || args.length > J_BATCH_CONTRACT_LIMITS.maxDisputeTransformers) {
    throw new Error(`DISPUTE_ARGUMENT_CANONICAL_CLAUSE_COUNT_INVALID:${args.length}`);
  }
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  return abiCoder.encode(['bytes[]'], [args]);
};

/**
 * What a queued fill may claim on chain. Intentional unilateral-dispute bounds: the gross want
 * amount (the Hub forfeits its unacknowledged taker fee rather than widening the 5-word Swap ABI),
 * capped at the signed want so a price-improved fill still executes.
 */
export const swapFillClaim = (
  offer: Pick<SwapOffer, 'giveAmount' | 'wantAmount'>,
  resolve: Extract<AccountTx, { type: 'swap_resolve' }>['data'],
): SwapFillArg | undefined => {
  if (resolve.giveAmount <= 0n || resolve.wantAmount <= 0n || resolve.giveAmount > offer.giveAmount) return undefined;
  return {
    give: resolve.giveAmount,
    want: resolve.wantAmount > offer.wantAmount ? offer.wantAmount : resolve.wantAmount,
  };
};

const buildPendingSwapFills = (account: Pick<AccountReplica, 'state' | 'pendingFrame' | 'mempool'>, plan: DisputeArgumentPlan): Map<OfferId, SwapFillArg> => {
  const fills = new Map<OfferId, SwapFillArg>();
  const planned = new Set([...plan.leftSwapOfferIds, ...plan.rightSwapOfferIds].map(asOfferId));
  // A resolve can arrive after this side has already built an optimistic frame.
  // Therefore the Account machine itself is the durable evidence source: first
  // the in-flight candidate, then later arrivals retained in its mempool. The
  // first resolve for an offer is authoritative for this signed ProofBody;
  // another fill cannot causally apply until that candidate is committed.
  for (const tx of [...(account.pendingFrame?.accountTxs ?? []), ...(account.mempool ?? [])]) {
    if (tx.type !== 'swap_resolve') continue;
    const offerId = asOfferId(tx.data.offerId);
    if (!planned.has(offerId) || fills.has(offerId)) continue;
    const offer = account.state.swapOffers.get(offerId) ?? account.state.swapOffers.get(tx.data.offerId);
    if (!offer) continue;
    const claim = swapFillClaim(offer, tx.data);
    if (claim) fills.set(offerId, claim);
  }
  return fills;
};

const hasArgumentData = (swapFills: readonly SwapFillArg[]): boolean =>
  swapFills.some(fill => fill.give > 0n && fill.want > 0n);

export function buildCurrentDisputeArgumentPlan(account: Pick<AccountReplica, 'state'>): DisputeArgumentPlan {
  // Dispute preparation freezes the Account before submission. Therefore the
  // one live AccountState is the positional authority until finality. Retaining
  // a historical plan here would create a second, potentially divergent state.
  //
  // We keep runtime IDs only in this derived off-chain plan. Solidity receives
  // compact positional arrays because pushing offerId/pullId strings into the
  // jurisdiction would burn gas and freeze runtime bookkeeping into the ABI.
  //
  // Cross-j orders have no swap row: their safety is represented by pull hash-ladders.
  const leftSwapOfferIds: string[] = [];
  const rightSwapOfferIds: string[] = [];
  for (const [offerId, offer] of sortTransformerEntries((account.state.swapOffers ?? new Map()).entries())) {
    if (offer.makerIsLeft) rightSwapOfferIds.push(offerId);
    else leftSwapOfferIds.push(offerId);
  }
  return { leftSwapOfferIds, rightSwapOfferIds };
}

/** The fills that each side would claim for the open orders of the other one, in the order of the signed proof. */
export const plannedSwapFills = (
  account: Pick<AccountReplica, 'state' | 'pendingFrame' | 'mempool'>,
): { left: SwapFillArg[]; right: SwapFillArg[] } => {
  const plan = buildCurrentDisputeArgumentPlan(account);
  const fills = buildPendingSwapFills(account, plan);
  const inOrder = (offerIds: readonly string[]) => offerIds.map(offerId => fills.get(asOfferId(offerId)) ?? ZERO_SWAP_FILL);
  return { left: inOrder(plan.leftSwapOfferIds), right: inOrder(plan.rightSwapOfferIds) };
};

export function buildDisputeArgumentsFromState(account: AccountReplica): {
  leftArguments: string;
  rightArguments: string;
  warnings: readonly OptionalDisputeArgumentWarning[];
} {
  const { left: leftSwapFills, right: rightSwapFills } = plannedSwapFills(account);
  let leftSwapIndex = 0;
  let rightSwapIndex = 0;
  // Solidity restarts its counterparty-owned swap indexes in every clause.
  // Keep a 1:1 positional slot for every canonical batch so a pull/loan batch
  // never shifts a later clause's index; trim only trailing empty slots so
  // canonical proofs without trailing arg-bearing subcontracts stay byte-identical.
  const argumentsByClause = buildCanonicalProofBatches(account).map(batch => {
    const leftCount = batch.swaps.filter(swap => (swap.flags & 1) === 0).length;
    const rightCount = batch.swaps.length - leftCount;
    const leftFills = leftSwapFills.slice(leftSwapIndex, leftSwapIndex + leftCount);
    const rightFills = rightSwapFills.slice(rightSwapIndex, rightSwapIndex + rightCount);
    leftSwapIndex += leftCount;
    rightSwapIndex += rightCount;
    return {
      left: batch.swaps.length > 0 ? encodeClauseEvaluatorArgs(leftFills) : '0x',
      right: batch.swaps.length > 0 ? encodeClauseEvaluatorArgs(rightFills) : '0x',
    };
  });
  const wrapTrimmed = (entries: string[]): string => {
    const trimmed = [...entries];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '0x') {
      trimmed.pop();
    }
    return trimmed.length === 0 ? '0x' : wrapTransformerArgs(trimmed);
  };
  const left = sanitizeOptionalDisputeArgument(
    hasArgumentData(leftSwapFills) ? wrapTrimmed(argumentsByClause.map(args => args.left)) : '0x',
    'dispute.state.left',
  );
  const right = sanitizeOptionalDisputeArgument(
    hasArgumentData(rightSwapFills) ? wrapTrimmed(argumentsByClause.map(args => args.right)) : '0x',
    'dispute.state.right',
  );
  return {
    leftArguments: left.value,
    rightArguments: right.value,
    warnings: [...left.warnings, ...right.warnings],
  };
}
