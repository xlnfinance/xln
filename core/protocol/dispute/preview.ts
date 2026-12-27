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
  const move = (index: number, amount: bigint): void => {
    deltas[index] = deltaAt(deltas, index) + amount;
  };
  for (const batch of batches) {
    for (const payment of batch.payments) {
      const tokenId = tokenIds[payment.deltaIndex];
      const revealed = evidence.revealedAt.get(payment.hash) ?? 0n;
      const deadlineMs = payment.revealedUntilTimestamp * 1000;
      const shortHash = `${payment.hash.slice(0, 10)}…`;
      if (revealed > 0n && revealed <= BigInt(payment.revealedUntilTimestamp)) {
        move(payment.deltaIndex, payment.amount);
        clauses.push({
          kind: 'payment',
          status: 'applied',
          tokenId,
          deltaApplied: payment.amount,
          deadlineMs,
          detail: `HTLC ${shortHash} secret revealed`,
        });
      } else {
        open.payments += 1;
        const lateReveal = revealed > BigInt(payment.revealedUntilTimestamp);
        const expiredUnrevealed = revealed === 0n
          && evidence.startedAtMs > 0
          && BigInt(Math.floor(evidence.startedAtMs / 1000)) > BigInt(payment.revealedUntilTimestamp);
        clauses.push({
          kind: 'payment',
          status: 'open',
          tokenId,
          potentialAmount: payment.amount,
          deadlineMs,
          detail: lateReveal
            ? `HTLC ${shortHash} revealed after deadline (expired)`
            : expiredUnrevealed
              ? `HTLC ${shortHash} expired (unrevealed)`
              : `HTLC ${shortHash} awaiting secret reveal`,
        });
      }
    }
    for (const swap of batch.swaps) {
      const makerIsLeft = (swap.flags & 1) !== 0;
      const taker = makerIsLeft ? 'right' : 'left';
      const fill = fills[taker][next[taker]++];
      const addTokenId = tokenIds[swap.addDeltaIndex];
      const subTokenId = tokenIds[swap.subDeltaIndex];
      if (!fill || !fillIsValid(swap, fill)) {
        open.orders += 1;
        clauses.push({
          kind: 'swap',
          status: 'open',
          tokenId: addTokenId,
          secondaryTokenId: subTokenId,
          potentialAmount: makerIsLeft ? -swap.addAmount : swap.addAmount,
          detail: (swap.flags & 2) !== 0 ? 'Fill-or-kill swap order (unfilled)' : 'Swap order (unfilled)',
        });
        continue;
      }
      const addDelta = makerIsLeft ? -fill.give : fill.give;
      const subDelta = makerIsLeft ? fill.want : -fill.want;
      move(swap.addDeltaIndex, addDelta);
      move(swap.subDeltaIndex, subDelta);
      clauses.push({
        kind: 'swap',
        status: 'applied',
        tokenId: addTokenId,
        secondaryTokenId: subTokenId,
        deltaApplied: addDelta,
        secondaryDeltaApplied: subDelta,
        detail: 'Swap order fill applied',
      });
    }
    for (const pull of batch.pulls) {
      const tokenId = tokenIds[pull.deltaIndex];
      const size = pull.amount < 0n ? -pull.amount : pull.amount;
      const applied = (size * BigInt(evidence.ladderFill.get(ladderHashForPull(pull)) ?? 0)) / FILL_DENOMINATOR;
      if (applied === 0n) {
        open.pulls += 1;
        clauses.push({
          kind: 'pull',
          status: 'open',
          tokenId,
          potentialAmount: pull.amount,
          detail: 'Cross-jurisdiction pull (no fill published)',
        });
      } else {
        const pullDelta = pull.amount < 0n ? -applied : applied;
        move(pull.deltaIndex, pullDelta);
        clauses.push({
          kind: 'pull',
          status: 'applied',
          tokenId,
          deltaApplied: pullDelta,
          detail: 'Cross-jurisdiction pull fill applied',
        });
      }
    }
    for (const loan of batch.loans) {
      const tokenId = tokenIds[loan.deltaIndex];
      const amount = lendingExitAmount(loan, evidence.startedAtMs);
      const loanDelta = loan.creditorIsLeft ? amount : -amount;
      move(loan.deltaIndex, loanDelta);
      clauses.push({
        kind: 'loan',
        status: 'applied',
        tokenId,
        deltaApplied: loanDelta,
        detail: 'Lending / savings covenant settled at dispute time',
      });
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
