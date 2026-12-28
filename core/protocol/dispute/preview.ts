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

export type DisputeClausePreview = Readonly<{
  kind: 'payment' | 'swap' | 'pull' | 'loan' | 'custom';
  status: 'applied' | 'open' | 'onchain-only';
  tokenId?: number | undefined;
  secondaryTokenId?: number | undefined;
  deltaApplied?: bigint | undefined;
  secondaryDeltaApplied?: bigint | undefined;
  potentialAmount?: bigint | undefined;
  deadlineMs?: number | undefined;
  detail: string;
}>;

export type DisputePreview = Readonly<{
  tokens: ReadonlyMap<number, DisputeTokenFinalization>;
  /** Signed promises that move nothing in this preview, because their condition is not met yet. */
  open: Readonly<{ payments: number; orders: number; pulls: number }>;
  /** Clauses of other contracts, which only the chain can evaluate. */
  custom: number;
  /** Per-clause breakdown matching the exact evaluation order in ClauseEvaluator.applyBatch. */
  clauses: readonly DisputeClausePreview[];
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
  tokenIds: readonly number[] = [],
): { deltas: bigint[]; open: DisputePreview['open']; clauses: DisputeClausePreview[] } {
  const deltas = [...before];
  const open = { payments: 0, orders: 0, pulls: 0 };
  const clauses: DisputeClausePreview[] = [];
  const next = { left: 0, right: 0 };
  const settle = (
    kind: DisputeClausePreview['kind'], deltaIndex: number, amount: bigint, detail: string,
    more?: Partial<DisputeClausePreview>,
  ): void => {
    deltas[deltaIndex] = deltaAt(deltas, deltaIndex) + amount;
    clauses.push({ kind, status: 'applied', tokenId: tokenIds[deltaIndex], deltaApplied: amount, detail, ...more });
  };
  const leaveOpen = (
    kind: DisputeClausePreview['kind'], deltaIndex: number, potentialAmount: bigint, detail: string,
    more?: Partial<DisputeClausePreview>,
  ): void => {
    clauses.push({ kind, status: 'open', tokenId: tokenIds[deltaIndex], potentialAmount, detail, ...more });
  };
  for (const batch of batches) {
    for (const payment of batch.payments) {
      const revealed = evidence.revealedAt.get(payment.hash) ?? 0n;
      const deadline = BigInt(payment.revealedUntilTimestamp);
      const timing = { deadlineMs: payment.revealedUntilTimestamp * 1000 };
      const name = `HTLC ${payment.hash.slice(0, 10)}…`;
      if (revealed > 0n && revealed <= deadline) {
        settle('payment', payment.deltaIndex, payment.amount, `${name} secret revealed`, timing);
        continue;
      }
      open.payments += 1;
      const { startedAtMs } = evidence;
      const state = revealed > 0n ? 'revealed after deadline (expired)'
        : startedAtMs > 0 && BigInt(Math.floor(startedAtMs / 1000)) > deadline ? 'expired (unrevealed)' : 'awaiting secret reveal';
      leaveOpen('payment', payment.deltaIndex, payment.amount, `${name} ${state}`, timing);
    }
    for (const swap of batch.swaps) {
      const makerIsLeft = (swap.flags & 1) !== 0;
      const taker = makerIsLeft ? 'right' : 'left';
      const fill = fills[taker][next[taker]++];
      const secondary = { secondaryTokenId: tokenIds[swap.subDeltaIndex] };
      if (!fill || !fillIsValid(swap, fill)) {
        open.orders += 1;
        leaveOpen('swap', swap.addDeltaIndex, makerIsLeft ? -swap.addAmount : swap.addAmount,
          (swap.flags & 2) !== 0 ? 'Fill-or-kill swap order (unfilled)' : 'Swap order (unfilled)', secondary);
        continue;
      }
      const subDelta = makerIsLeft ? fill.want : -fill.want;
      settle('swap', swap.addDeltaIndex, makerIsLeft ? -fill.give : fill.give, 'Swap order fill applied',
        { ...secondary, secondaryDeltaApplied: subDelta });
      deltas[swap.subDeltaIndex] = deltaAt(deltas, swap.subDeltaIndex) + subDelta;
    }
    for (const pull of batch.pulls) {
      const size = pull.amount < 0n ? -pull.amount : pull.amount;
      const applied = (size * BigInt(evidence.ladderFill.get(ladderHashForPull(pull)) ?? 0)) / FILL_DENOMINATOR;
      if (applied === 0n) {
        open.pulls += 1;
        leaveOpen('pull', pull.deltaIndex, pull.amount, 'Cross-jurisdiction pull (no fill published)');
      } else {
        settle('pull', pull.deltaIndex, pull.amount < 0n ? -applied : applied, 'Cross-jurisdiction pull fill applied');
      }
    }
    for (const loan of batch.loans) {
      const amount = lendingExitAmount(loan, evidence.startedAtMs);
      settle('loan', loan.deltaIndex, loan.creditorIsLeft ? amount : -amount,
        'Lending / savings covenant settled at dispute time');
    }
  }
  return { deltas, open, clauses };
}

const NOTHING: Reserve = { amount: 0n, debt: 0n };

export function previewDispute(account: ProofAccount, evidence: DisputeEvidence): DisputePreview {
  // The position of a token in the proof is its place in ascending order, as buildCanonicalProofBatches counts it.
  const rows = [...account.state.deltas].sort(([left], [right]) => left - right);
  const tokenIds = rows.map(([tokenId]) => tokenId);
  const { deltas, open, clauses } = applyProofClauses(
    rows.map(([, { ondelta, offdelta }]) => ondelta + offdelta),
    buildCanonicalProofBatches(account),
    plannedSwapFills(account),
    evidence,
    tokenIds,
  );
  const customEntries = [...(account.state.subcontracts?.entries() ?? [])].filter(([, claim]) => !('kind' in claim));
  for (const [key] of customEntries) {
    clauses.push({
      kind: 'custom',
      status: 'onchain-only',
      detail: `Custom contract clause (${key.slice(0, 12)}…)`,
    });
  }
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
    custom: customEntries.length,
    clauses,
  };
}
