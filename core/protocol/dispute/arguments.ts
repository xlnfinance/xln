import { ethers } from 'ethers';
import type { AccountReplica } from '../../types/account';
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
  paymentHashlocks: readonly string[];
  leftSwapOfferIds: readonly string[];
  rightSwapOfferIds: readonly string[];
  leftPullIds: readonly string[];
  rightPullIds: readonly string[];
}>;

const MAX_FILL_RATIO = 0xffff;
const ZERO_SWAP_FILL: SwapFillArg = { give: 0n, want: 0n };

export const CLAUSE_EVALUATOR_ARGS_ABI_TYPE = 'tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)';

const clampFillRatio = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= MAX_FILL_RATIO) return MAX_FILL_RATIO;
  return Math.floor(value);
};

// Dispute arguments carry only same-jurisdiction evidence (exact swap fills,
// payment secrets). Cross-j pulls are absent by design: their settlement reads
// the Depository hash-ladder reveal registry, so no dispute calldata may assert
// a cross-j fill. Keep this tuple in byte parity with
// ClauseEvaluator.Arguments — the dispute ABI gate rejects drift.
export const encodeClauseEvaluatorArgs = (
  swapFills: readonly SwapFillArg[],
  secrets: readonly string[],
): string => {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  return abiCoder.encode(
    [CLAUSE_EVALUATOR_ARGS_ABI_TYPE],
    [
      {
        swapFills: swapFills.map(fill => ({ give: fill.give, want: fill.want })),
        secrets,
      },
    ],
  );
};

export const wrapTransformerArgs = (args: string[]): string => {
  if (args.length < 1 || args.length > J_BATCH_CONTRACT_LIMITS.maxDisputeTransformers) {
    throw new Error(`DISPUTE_ARGUMENT_CANONICAL_CLAUSE_COUNT_INVALID:${args.length}`);
  }
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  return abiCoder.encode(['bytes[]'], [args]);
};

const fillForRatio = (totalGive: bigint, totalWant: bigint, ratioValue: number): SwapFillArg => {
  const ratio = BigInt(clampFillRatio(ratioValue));
  if (ratio === 0n) return ZERO_SWAP_FILL;
  const max = BigInt(MAX_FILL_RATIO);
  const give = ratio >= max ? totalGive : (totalGive * ratio) / max;
  if (give === 0n) return ZERO_SWAP_FILL;
  const want = ratio >= max ? totalWant : (totalWant * ratio + max - 1n) / max;
  return { give, want };
};

const buildPendingSwapFills = (account: AccountReplica, plan: DisputeArgumentPlan): Map<OfferId, SwapFillArg> => {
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
    const maxGive = offer.quantizedGive ?? offer.giveAmount;
    const maxWant = offer.quantizedWant ?? offer.wantAmount;
    const { executionGiveAmount, executionWantAmount, fillRatio } = tx.data;
    if (executionGiveAmount !== undefined && executionWantAmount !== undefined) {
      if (executionGiveAmount <= 0n || executionWantAmount <= 0n || executionGiveAmount > maxGive) continue;
      // Intentional unilateral-dispute bounds: submit gross executionWantAmount
      // (Hub forfeits unacknowledged taker fees rather than expanding the 5-word
      // Swap ABI) and clamp want to signed maxWant (swap.subAmount) so price-improved
      // fills execute up to the maker's signed allowance instead of degrading to 0%.
      const clampedWant = executionWantAmount > maxWant ? maxWant : executionWantAmount;
      fills.set(offerId, { give: executionGiveAmount, want: clampedWant });
      continue;
    }
    if (!Number.isSafeInteger(fillRatio) || fillRatio <= 0 || fillRatio > MAX_FILL_RATIO) continue;
    const derived = fillForRatio(maxGive, maxWant, fillRatio);
    if (derived.give > 0n && derived.want > 0n) fills.set(offerId, derived);
  }
  return fills;
};

const hasArgumentData = (swapFills: readonly SwapFillArg[], secrets: readonly string[]): boolean =>
  swapFills.some(fill => fill.give > 0n && fill.want > 0n) || secrets.length > 0;

export function buildCurrentDisputeArgumentPlan(account: AccountReplica): DisputeArgumentPlan {
  // Dispute preparation freezes the Account before submission. Therefore the
  // one live AccountState is the positional authority until finality. Retaining
  // a historical plan here would create a second, potentially divergent state.
  //
  // We keep runtime IDs only in this derived off-chain plan. Solidity receives
  // compact positional arrays because pushing offerId/pullId strings into the
  // jurisdiction would burn gas and freeze runtime bookkeeping into the ABI.
  //
  // Cross-j offers are intentionally excluded here: their safety is represented
  // by pull hash-ladders, not same-j swap fill ratios.
  const paymentHashlocks = sortTransformerEntries((account.state.locks ?? new Map()).entries()).map(([, lock]) =>
    String(lock.hashlock),
  );
  const leftSwapOfferIds: string[] = [];
  const rightSwapOfferIds: string[] = [];
  for (const [offerId, offer] of sortTransformerEntries((account.state.swapOffers ?? new Map()).entries())) {
    if (offer.crossJurisdiction) continue;
    if (offer.makerIsLeft) rightSwapOfferIds.push(offerId);
    else leftSwapOfferIds.push(offerId);
  }
  const leftPullIds: string[] = [];
  const rightPullIds: string[] = [];
  for (const [pullId, pull] of sortTransformerEntries((account.state.pulls ?? new Map()).entries())) {
    if (pull.amount >= 0n) leftPullIds.push(pullId);
    else rightPullIds.push(pullId);
  }
  return { paymentHashlocks, leftSwapOfferIds, rightSwapOfferIds, leftPullIds, rightPullIds };
}

export function buildDisputeArgumentsFromState(
  account: AccountReplica,
  options: { secretsSide: DisputeArgumentSide | 'none' },
  secrets: readonly string[],
): {
  leftArguments: string;
  rightArguments: string;
  warnings: readonly OptionalDisputeArgumentWarning[];
} {
  const plan = buildCurrentDisputeArgumentPlan(account);
  const swapFills = buildPendingSwapFills(account, plan);
  const leftSwapFills = plan.leftSwapOfferIds.map(offerId => swapFills.get(asOfferId(offerId)) ?? ZERO_SWAP_FILL);
  const rightSwapFills = plan.rightSwapOfferIds.map(offerId => swapFills.get(asOfferId(offerId)) ?? ZERO_SWAP_FILL);
  const leftSecrets = options.secretsSide === 'left' ? [...secrets] : [];
  const rightSecrets = options.secretsSide === 'right' ? [...secrets] : [];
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
    const hasArgBatch = batch.payments.length > 0 || batch.swaps.length > 0;
    return {
      left: hasArgBatch ? encodeClauseEvaluatorArgs(leftFills, leftSecrets) : '0x',
      right: hasArgBatch ? encodeClauseEvaluatorArgs(rightFills, rightSecrets) : '0x',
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
    hasArgumentData(leftSwapFills, leftSecrets) ? wrapTrimmed(argumentsByClause.map(args => args.left)) : '0x',
    'dispute.state.left',
  );
  const right = sanitizeOptionalDisputeArgument(
    hasArgumentData(rightSwapFills, rightSecrets) ? wrapTrimmed(argumentsByClause.map(args => args.right)) : '0x',
    'dispute.state.right',
  );
  return {
    leftArguments: left.value,
    rightArguments: right.value,
    warnings: [...left.warnings, ...right.warnings],
  };
}
