import { ethers } from 'ethers';
import { BATCH_ABI, type ProofBodyStruct } from '../protocol/dispute/proof-body';
import {
  CLAUSE_EVALUATOR_ARGS_ABI_TYPE,
  encodeClauseEvaluatorArgs,
  wrapTransformerArgs,
  type SwapFillArg,
} from '../protocol/dispute/arguments';
import { J_BATCH_CONTRACT_LIMITS, sanitizeOptionalDisputeArgument } from '../jurisdiction/machine/batch';
import { haltRuntimeFailure } from '../protocol/errors/failure-taxonomy';
import { collectKnownDisputeSecretsForHashlocks } from './dispute-arguments';
import { forkAccountReplicaShell } from '../account/state/account-replica-shell';
import { applyAccountTxToMutableReplica } from '../account/tx/apply';
import type { AccountReplica, SwapOffer } from '../types/account';
import type { PaybookEntry } from './types';

const coder = ethers.AbiCoder.defaultAbiCoder();
const batchType = ethers.ParamType.from(BATCH_ABI);
const MAX_CLAUSE_SECRETS = 64;

const decodeCanonicalDeltaBatch = (encodedBatch: ethers.BytesLike, context: string) => {
  try {
    return coder.decode([batchType], encodedBatch)[0];
  } catch (error) {
    throw haltRuntimeFailure(
      'DISPUTE_CANONICAL_DELTA_BATCH_INVALID',
      `${context}:${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

// The authenticated body owns clause positions. A retained N8 HTLC can pay
// Alice only if her unpublished preimage reaches the finalizer arguments;
// neither N7 positions nor Bob's start-time arguments authorize that evidence.
export const refreshDisputeSecretArguments = (
  body: ProofBodyStruct,
  existing: string,
  readEntry: (hashlock: string) => PaybookEntry | undefined,
  counterparty: string,
  clauseEvaluator: string,
): string => {
  const previous: readonly string[] = existing === '0x' ? [] : coder.decode(['bytes[]'], existing)[0];
  let changed = false;
  const baseClauses = body.transformers.map((_, index) => previous[index] ?? '0x');
  const clauses = [...baseClauses];
  for (let index = 0; index < body.transformers.length; index += 1) {
    const clause = body.transformers[index];
    if (!clause) continue;
    const original = previous[index] ?? '0x';
    if (String(clause.transformerAddress).toLowerCase() !== clauseEvaluator.toLowerCase()) continue;
    const batch = decodeCanonicalDeltaBatch(clause.encodedBatch, 'dispute.refresh.secrets');
    const hashlocks = Array.from(batch.payment as readonly { hash: string }[], payment => payment.hash);
    const known = collectKnownDisputeSecretsForHashlocks(hashlocks, readEntry, counterparty);
    if (known.length === 0) continue;
    const decoded = original === '0x'
      ? { swapFills: [] as SwapFillArg[], secrets: [] as string[] }
      : coder.decode([CLAUSE_EVALUATOR_ARGS_ABI_TYPE], original)[0];
    const swapFills: SwapFillArg[] = Array.from(decoded.swapFills, (fill: { give: bigint; want: bigint }) => ({
      give: BigInt(fill.give),
      want: BigInt(fill.want),
    }));
    const secrets = Array.from(decoded.secrets as readonly string[], secret => secret.toLowerCase());
    const seen = new Set(secrets);
    let clauseChanged = false;
    for (const candidate of known) {
      const normalized = candidate.toLowerCase();
      if (seen.has(normalized) || secrets.length >= MAX_CLAUSE_SECRETS) continue;
      const trialSecrets = [...secrets, normalized];
      const trialClauses = [...clauses];
      trialClauses[index] = encodeClauseEvaluatorArgs(swapFills, trialSecrets);
      const encodedTrial = wrapTransformerArgs(trialClauses);
      const byteLength = (encodedTrial.length - 2) / 2;
      if (byteLength > J_BATCH_CONTRACT_LIMITS.maxDisputeStarterArgumentsBytes) break;
      secrets.push(normalized);
      seen.add(normalized);
      clauses[index] = trialClauses[index] as string;
      clauseChanged = true;
    }
    if (clauseChanged) changed = true;
  }
  const sanitizedExisting = sanitizeOptionalDisputeArgument(existing, 'dispute.refresh.secrets').value;
  if (!changed) return sanitizedExisting;
  const refreshed = sanitizeOptionalDisputeArgument(wrapTransformerArgs(clauses), 'dispute.refresh.secrets').value;
  return refreshed === '0x' && sanitizedExisting !== '0x' ? sanitizedExisting : refreshed;
};

export type PreFreezeSwapCandidate = Readonly<{
  offer: SwapOffer;
  fill: SwapFillArg;
}>;

const MAX_FILL_RATIO = 65_535;
const ZERO_FILL: SwapFillArg = { give: 0n, want: 0n };

const hasPositiveQuantized = (offer: SwapOffer): boolean => {
  const give: bigint | undefined = offer.quantizedGive;
  const want: bigint | undefined = offer.quantizedWant;
  return give !== undefined && want !== undefined && give > 0n && want > 0n;
};

/**
 * Capture pre-freeze `swap_resolve` fills from uncommitted txs before dispute freeze deletes `pendingFrame`.
 * When `excludePendingFrame` is true (counterparty started with our unACKed `pendingFrame`), fills already
 * settled in `pendingFrame` are reflected in its offdeltas and MUST NOT be matched onto remaining open offers.
 */
export const capturePreFreezeSwapFills = (
  account: AccountReplica,
  callerIsLeft: boolean,
  excludePendingFrame = false,
): PreFreezeSwapCandidate[] => {
  const closedInPending = new Set<string>();
  if (excludePendingFrame) {
    for (const tx of account.pendingFrame?.accountTxs ?? []) {
      if (tx.type === 'swap_resolve') {
        closedInPending.add(tx.data.offerId);
      }
    }
  }
  const sourceTxs = excludePendingFrame
    ? (account.mempool ?? [])
    : [...(account.pendingFrame?.accountTxs ?? []), ...(account.mempool ?? [])];
  const fills = new Map<string, SwapFillArg>();
  const offers = account.state.swapOffers ?? new Map<string, SwapOffer>();
  for (const tx of sourceTxs) {
    if (tx.type !== 'swap_resolve') continue;
    const offerId = tx.data.offerId;
    if (fills.has(offerId) || closedInPending.has(offerId)) continue;
    const offer = offers.get(offerId);
    if (!offer || offer.crossJurisdiction || offer.makerIsLeft === callerIsLeft) continue;
    if (!hasPositiveQuantized(offer)) continue;
    const maxGive = offer.quantizedGive;
    const maxWant = offer.quantizedWant;
    const { executionGiveAmount, executionWantAmount, fillRatio } = tx.data;
    if (executionGiveAmount !== undefined && executionWantAmount !== undefined) {
      if (executionGiveAmount <= 0n || executionWantAmount <= 0n || executionGiveAmount > maxGive) continue;
      fills.set(offerId, { give: executionGiveAmount, want: executionWantAmount > maxWant ? maxWant : executionWantAmount });
      continue;
    }
    if (!Number.isSafeInteger(fillRatio) || fillRatio <= 0 || fillRatio > MAX_FILL_RATIO) continue;
    const ratio = BigInt(fillRatio);
    const full = BigInt(MAX_FILL_RATIO);
    const give = (maxGive * ratio) / full;
    const want = (maxWant * ratio + full - 1n) / full;
    if (give > 0n && want > 0n) fills.set(offerId, { give, want });
  }
  return Array.from(offers.values())
    .filter(offer => !offer.crossJurisdiction && offer.makerIsLeft !== callerIsLeft && !closedInPending.has(offer.offerId))
    .sort((left, right) => (left.offerId < right.offerId ? -1 : left.offerId > right.offerId ? 1 : 0))
    .map(offer => ({ offer, fill: fills.get(offer.offerId) ?? ZERO_FILL }));
};

/** The Account as our unanswered proposal leaves it: the state of the proof that proposal carries. */
export const accountAfterOwnProposal = async (account: AccountReplica): Promise<AccountReplica | undefined> => {
  const pendingFrame = account.pendingFrame;
  const pendingDispute = account.pendingAccountInput?.proposal.disputeHanko;
  if (!pendingFrame || !pendingDispute || pendingFrame.jHeight === undefined) return undefined;
  const candidate = forkAccountReplicaShell(account);
  delete candidate.pendingFrame;
  delete candidate.pendingAccountInput;
  // We signed the proposal while the Account was active. The freeze came later and closes only new work.
  candidate.status = 'active';
  candidate.mempool = [...account.mempool];
  for (const tx of pendingFrame.accountTxs) {
    const applied = await applyAccountTxToMutableReplica(
      candidate, tx, pendingDispute.proposerIsLeft, pendingFrame.timestamp, pendingFrame.jHeight, false,
    );
    if (!applied.ok) return undefined;
  }
  return candidate;
};

/**
 * When the counterparty started a dispute with our own unACKed `pendingFrame`,
 * evaluate queued `account.mempool` `swap_resolve` fills against the post-pending
 * candidate `swapOffers` (mirroring Rust `PostPendingDisputeView::mempool_swap_fills`).
 */
export const captureDisputeStartedPreFreezeSwapFills = async (
  account: AccountReplica,
  callerIsLeft: boolean,
  ownPendingSelected: boolean,
): Promise<PreFreezeSwapCandidate[]> => {
  if (!ownPendingSelected) {
    return capturePreFreezeSwapFills(account, callerIsLeft, false);
  }
  const candidate = await accountAfterOwnProposal(account);
  if (!candidate) return [];
  return capturePreFreezeSwapFills(candidate, callerIsLeft, false);
};

/** Match pre-freeze `swap_resolve` fills against `body`'s open counterparty-owned `Swap` clauses. */
export const buildStartedExitSwapArguments = (
  body: ProofBodyStruct,
  clauseEvaluator: string,
  callerIsLeft: boolean,
  candidates: readonly PreFreezeSwapCandidate[],
): string => {
  if (!candidates.some(item => item.fill.give > 0n && item.fill.want > 0n)) return '0x';
  const used = candidates.map(() => false);
  const evaluator = clauseEvaluator.toLowerCase();
  let hasNonZero = false;
  const clauses = body.transformers.map(clause => {
    if (String(clause.transformerAddress).toLowerCase() !== evaluator) return '0x';
    const batch = decodeCanonicalDeltaBatch(clause.encodedBatch, 'dispute.started_exit.swaps');
    const swaps = Array.from(batch.swap as readonly {
      flags: bigint | number;
      addDeltaIndex: bigint;
      addAmount: bigint;
      subDeltaIndex: bigint;
      subAmount: bigint;
    }[]);
    const ownFills: SwapFillArg[] = [];
    for (const swap of swaps) {
      const ownerIsLeft = (Number(swap.flags) & 1) !== 0;
      if (ownerIsLeft === callerIsLeft) continue;
      const giveToken = body.tokenIds[Number(swap.addDeltaIndex)];
      const wantToken = body.tokenIds[Number(swap.subDeltaIndex)];
      const giveAmount = BigInt(swap.addAmount);
      const wantAmount = BigInt(swap.subAmount);
      const matchIndex = candidates.findIndex((item, index) => (
        !used[index]
        && giveToken !== undefined && wantToken !== undefined
        && item.offer.giveTokenId === Number(giveToken)
        && item.offer.wantTokenId === Number(wantToken)
        && hasPositiveQuantized(item.offer)
        && item.offer.quantizedGive === giveAmount
        && item.offer.quantizedWant === wantAmount
      ));
      if (matchIndex >= 0) {
        used[matchIndex] = true;
        const matched = candidates[matchIndex];
        const fill = matched ? matched.fill : ZERO_FILL;
        if (fill.give > 0n && fill.want > 0n) hasNonZero = true;
        ownFills.push(fill);
      } else {
        ownFills.push(ZERO_FILL);
      }
    }
    return encodeClauseEvaluatorArgs(ownFills, []);
  });
  return hasNonZero
    ? sanitizeOptionalDisputeArgument(wrapTransformerArgs(clauses), 'dispute.started_exit.swaps').value
    : '0x';
};

/** Preimages known for unrevealed `Payment` hashlocks in `body` whose on-chain reveal window is still open. */
export const collectKnownProofBodyPaymentRevealSecrets = (
  body: ProofBodyStruct,
  readEntry: (hashlock: string) => PaybookEntry | undefined,
  counterparty: string,
  clauseEvaluator: string,
  nowSec: number,
): string[] => {
  const evaluator = clauseEvaluator.toLowerCase();
  const hashlocks: string[] = [];
  const now = BigInt(Math.max(0, Math.floor(nowSec)));
  for (const clause of body.transformers) {
    if (String(clause.transformerAddress).toLowerCase() !== evaluator) continue;
    const batch = decodeCanonicalDeltaBatch(clause.encodedBatch, 'dispute.payment_reveals');
    const payments = Array.from(batch.payment as readonly { revealedUntilTimestamp: bigint; hash: string }[]);
    for (const payment of payments) {
      if (BigInt(payment.revealedUntilTimestamp) < now) continue;
      const hashlock = payment.hash.toLowerCase();
      const entry = readEntry(hashlock);
      if (entry && !entry.revealedOnChain) hashlocks.push(hashlock);
    }
  }
  return hashlocks.length === 0 ? [] : collectKnownDisputeSecretsForHashlocks(hashlocks, readEntry, counterparty);
};
