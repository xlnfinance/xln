/**
 * What a dispute over the present signed state would pay, token by token.
 *
 * The signed clauses are applied as ClauseEvaluator.applyBatch applies them, and the
 * result goes through the Depository mirror in finalization.ts. Nothing is sent.
 */
import type { AccountReplica } from '../../types/account';
import { ladderHashForPull } from '../htlc/registry-slot';
import { plannedSwapFills, type SwapFillArg } from './arguments';
import { deriveDisputeTokenFinalization, type DisputeTokenFinalization } from './finalization';
import { lendingExitAmount } from './lending-covenant';
import type { RuntimeBatch, RuntimeSwap } from './proof-body';
import { buildCanonicalProofBatches } from './proof-builder';

const FILL_DENOMINATOR = 65_535n;

type ProofAccount = Pick<AccountReplica, 'state' | 'pendingFrame' | 'mempool'>;
type Reserve = Readonly<{ amount: bigint; debt: bigint }>;

/** What the contracts know beside the signed state. A missing entry means that nothing was read or published. */
export type DisputeEvidence = Readonly<{
  reserves: ReadonlyMap<number, Readonly<{ left: Reserve; right: Reserve }>>;
  /** The hash of a payment to the second in which its secret was published. */
  revealedAt: ReadonlyMap<string, bigint>;
  /** The hash of a cross-network ladder to its published ratio, of 65535. */
  ladderFill: ReadonlyMap<string, number>;
  /** When the dispute starts: loans and savings earn interest until then. */
  startedAtMs: number;
}>;

export type DisputePreview = Readonly<{
  tokens: ReadonlyMap<number, DisputeTokenFinalization>;
  /** Signed promises that move nothing in this preview, because their condition is not met yet. */
  open: Readonly<{ payments: number; orders: number; pulls: number }>;
  /** Clauses of other contracts, which only the chain can evaluate. */
  custom: number;
}>;

/** The published evidence that the signed clauses of an Account ask for. */
export const disputeEvidenceKeys = (account: Pick<AccountReplica, 'state'>): { secrets: string[]; ladders: string[] } => {
  const batches = buildCanonicalProofBatches(account);
  return {
    secrets: batches.flatMap(batch => batch.payments.map(payment => payment.hash)),
    ladders: batches.flatMap(batch => batch.pulls.map(ladderHashForPull)),
  };
};

const fillIsValid = (swap: RuntimeSwap, { give, want }: SwapFillArg): boolean =>
  give > 0n && want > 0n && give <= swap.addAmount && want <= swap.subAmount
  && want * swap.addAmount >= give * swap.subAmount
  && ((swap.flags & 2) === 0 || ((swap.flags & 4) !== 0 ? give === swap.addAmount : want === swap.subAmount));

const deltaAt = (deltas: readonly bigint[], index: number): bigint => {
  const delta = deltas[index];
  if (delta === undefined) throw new Error(`DISPUTE_PREVIEW_DELTA_INDEX:${index}`);
  return delta;
};

/** The clauses of one proof over the allocation of every token, in the order of the contract. */
export function applyProofClauses(
  before: readonly bigint[],
  batches: readonly RuntimeBatch[],
  fills: Readonly<{ left: readonly SwapFillArg[]; right: readonly SwapFillArg[] }>,
  evidence: Omit<DisputeEvidence, 'reserves'>,
): { deltas: bigint[]; open: DisputePreview['open'] } {
  const deltas = [...before];
  const open = { payments: 0, orders: 0, pulls: 0 };
  const next = { left: 0, right: 0 };
  const move = (index: number, amount: bigint): void => {
    deltas[index] = deltaAt(deltas, index) + amount;
  };
  for (const batch of batches) {
    for (const payment of batch.payments) {
      const revealed = evidence.revealedAt.get(payment.hash) ?? 0n;
      if (revealed > 0n && revealed <= BigInt(payment.revealedUntilTimestamp)) move(payment.deltaIndex, payment.amount);
      else open.payments += 1;
    }
    for (const swap of batch.swaps) {
      const makerIsLeft = (swap.flags & 1) !== 0;
      const taker = makerIsLeft ? 'right' : 'left';
      const fill = fills[taker][next[taker]++];
      if (!fill || !fillIsValid(swap, fill)) {
        open.orders += 1;
        continue;
      }
      move(swap.addDeltaIndex, makerIsLeft ? -fill.give : fill.give);
      move(swap.subDeltaIndex, makerIsLeft ? fill.want : -fill.want);
    }
    for (const pull of batch.pulls) {
      const size = pull.amount < 0n ? -pull.amount : pull.amount;
      const applied = (size * BigInt(evidence.ladderFill.get(ladderHashForPull(pull)) ?? 0)) / FILL_DENOMINATOR;
      if (applied === 0n) open.pulls += 1;
      else move(pull.deltaIndex, pull.amount < 0n ? -applied : applied);
    }
    for (const loan of batch.loans) {
      const amount = lendingExitAmount(loan, evidence.startedAtMs);
      move(loan.deltaIndex, loan.creditorIsLeft ? amount : -amount);
    }
  }
  return { deltas, open };
}

const NOTHING: Reserve = { amount: 0n, debt: 0n };

export function previewDispute(account: ProofAccount, evidence: DisputeEvidence): DisputePreview {
  // The position of a token in the proof is its place in ascending order, as buildCanonicalProofBatches counts it.
  const rows = [...account.state.deltas].sort(([left], [right]) => left - right);
  const { deltas, open } = applyProofClauses(
    rows.map(([, { ondelta, offdelta }]) => ondelta + offdelta),
    buildCanonicalProofBatches(account),
    plannedSwapFills(account),
    evidence,
  );
  return {
    tokens: new Map(rows.map(([tokenId, { collateral, ondelta }], index) => {
      const { left, right } = evidence.reserves.get(tokenId) ?? { left: NOTHING, right: NOTHING };
      return [tokenId, deriveDisputeTokenFinalization({
        tokenId, collateral, ondelta, offdelta: deltaAt(deltas, index) - ondelta,
        leftReserve: left.amount, rightReserve: right.amount,
        existingDebtOutstanding: { left: left.debt, right: right.debt },
      })];
    })),
    open,
    custom: [...account.state.subcontracts?.values() ?? []].filter(claim => !('kind' in claim)).length,
  };
}
