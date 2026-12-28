import { ethers } from 'ethers';
import { BATCH_ABI, type ProofBodyStruct } from '../protocol/dispute/proof-body';
import {
  buildDisputeArgumentsFromState,
  encodeClauseEvaluatorArgs,
  swapFillClaim,
  wrapTransformerArgs,
  type SwapFillArg,
} from '../protocol/dispute/arguments';
import { sanitizeOptionalDisputeArgument } from '../jurisdiction/machine/batch';
import { haltRuntimeFailure } from '../protocol/errors/failure-taxonomy';
import { forkAccountReplicaShell } from '../account/state/account-replica-shell';
import { applyAccountTxToMutableReplica } from '../account/tx/apply';
import type { AccountConsensusContext } from '../account/consensus/context';
import { rewindOwnProposalProofCursors, trustingOwnHankos } from '../account/consensus/frame/commit-transition';
import {
  buildAccountProofBodyFromJurisdictions,
  type AccountJurisdictionView,
} from '../account/consensus/helpers';
import { uncommittedAccountTxs } from '../account/input/mempool';
import type { AccountReplica, SwapOffer } from '../types/account';

const coder = ethers.AbiCoder.defaultAbiCoder();
const batchType = ethers.ParamType.from(BATCH_ABI);

export const decodeCanonicalDeltaBatch = (encodedBatch: ethers.BytesLike, context: string) => {
  try {
    return coder.decode([batchType], encodedBatch)[0];
  } catch (error) {
    throw haltRuntimeFailure(
      'DISPUTE_CANONICAL_DELTA_BATCH_INVALID',
      `${context}:${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

export const buildDisputeArgumentsForCurrentState = (
  account: AccountReplica,
  jurisdictions: AccountJurisdictionView,
  proofbodyHash: string,
): ReturnType<typeof buildDisputeArgumentsFromState> => {
  const currentProof = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
  if (currentProof.proofBodyHash.toLowerCase() !== proofbodyHash.toLowerCase()) {
    throw new Error(
      `DISPUTE_FROZEN_STATE_PROOF_MISMATCH:${proofbodyHash}:${currentProof.proofBodyHash}`,
    );
  }
  return buildDisputeArgumentsFromState(account);
};

export type PreFreezeSwapCandidate = Readonly<{
  offer: SwapOffer;
  fill: SwapFillArg;
}>;

const ZERO_FILL: SwapFillArg = { give: 0n, want: 0n };

/** Capture `swap_resolve` fills of uncommitted txs before the dispute freeze deletes them. */
export const capturePreFreezeSwapFills = (
  account: AccountReplica,
  callerIsLeft: boolean,
): PreFreezeSwapCandidate[] => {
  const fills = new Map<string, SwapFillArg>();
  const offers = account.state.swapOffers;
  for (const tx of uncommittedAccountTxs(account)) {
    if (tx.type !== 'swap_resolve') continue;
    const offerId = tx.data.offerId;
    const offer = offers.get(offerId);
    if (fills.has(offerId) || !offer || offer.makerIsLeft === callerIsLeft) continue;
    const claim = swapFillClaim(offer, tx.data);
    if (claim) fills.set(offerId, claim);
  }
  return Array.from(offers.values())
    .filter(offer => offer.makerIsLeft !== callerIsLeft)
    .sort((left, right) => (left.offerId < right.offerId ? -1 : left.offerId > right.offerId ? 1 : 0))
    .map(offer => ({ offer, fill: fills.get(offer.offerId) ?? ZERO_FILL }));
};

/** The Account as our unanswered proposal leaves it: the state of the proof that proposal carries. */
export const accountAfterOwnProposal = async (
  account: AccountReplica,
  context: AccountConsensusContext,
): Promise<AccountReplica | undefined> => {
  const pendingFrame = account.pendingFrame;
  const pendingDispute = account.pendingAccountInput?.proposal.disputeHanko;
  if (!pendingFrame || !pendingDispute || pendingFrame.jHeight === undefined) return undefined;
  const candidate = forkAccountReplicaShell(account);
  delete candidate.pendingFrame;
  delete candidate.pendingAccountInput;
  // We signed the proposal while the Account was active. The freeze came later and closes only new work.
  candidate.status = 'active';
  candidate.mempool = [...account.mempool];
  const replayContext = trustingOwnHankos(context, account.proofHeader.fromEntity);
  for (const tx of pendingFrame.accountTxs) {
    rewindOwnProposalProofCursors(candidate, tx);
    const applied = await applyAccountTxToMutableReplica(
      candidate, tx, pendingDispute.proposerIsLeft, pendingFrame.timestamp, pendingFrame.jHeight,
      { consensusContext: replayContext },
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
  context: AccountConsensusContext,
): Promise<PreFreezeSwapCandidate[]> => {
  if (!ownPendingSelected) {
    return capturePreFreezeSwapFills(account, callerIsLeft);
  }
  const candidate = await accountAfterOwnProposal(account, context);
  if (!candidate) return [];
  return capturePreFreezeSwapFills(candidate, callerIsLeft);
};

/** Match pre-freeze `swap_resolve` fills against `body`'s open counterparty-owned `Swap` clauses. */
export const buildStartedExitSwapArguments = (
  body: ProofBodyStruct,
  clauseEvaluator: string,
  callerIsLeft: boolean,
  candidates: readonly PreFreezeSwapCandidate[],
): string => {
  if (!candidates.some(item => item.fill.give > 0n && item.fill.want > 0n)) return '0x';
  const unmatched = [...candidates];
  const evaluator = clauseEvaluator.toLowerCase();
  let hasNonZero = false;
  const clauses = body.transformers.map(clause => {
    if (String(clause.transformerAddress).toLowerCase() !== evaluator) return '0x';
    const batch = decodeCanonicalDeltaBatch(clause.encodedBatch, 'dispute.started_exit.swaps');
    const swaps = batch.swap as readonly {
      flags: bigint | number;
      addDeltaIndex: bigint;
      addAmount: bigint;
      subDeltaIndex: bigint;
      subAmount: bigint;
    }[];
    const ownFills: SwapFillArg[] = [];
    for (const swap of swaps) {
      const ownerIsLeft = (Number(swap.flags) & 1) !== 0;
      if (ownerIsLeft === callerIsLeft) continue;
      const giveToken = body.tokenIds[Number(swap.addDeltaIndex)];
      const wantToken = body.tokenIds[Number(swap.subDeltaIndex)];
      const index = unmatched.findIndex(({ offer }) => (
        giveToken !== undefined && wantToken !== undefined
        && offer.giveTokenId === Number(giveToken)
        && offer.wantTokenId === Number(wantToken)
        && offer.giveAmount === BigInt(swap.addAmount)
        && offer.wantAmount === BigInt(swap.subAmount)
      ));
      const [matched] = index < 0 ? [] : unmatched.splice(index, 1);
      const fill = matched?.fill ?? ZERO_FILL;
      if (fill.give > 0n && fill.want > 0n) hasNonZero = true;
      ownFills.push(fill);
    }
    return encodeClauseEvaluatorArgs(ownFills);
  });
  return hasNonZero
    ? sanitizeOptionalDisputeArgument(wrapTransformerArgs(clauses), 'dispute.started_exit.swaps').value
    : '0x';
};
