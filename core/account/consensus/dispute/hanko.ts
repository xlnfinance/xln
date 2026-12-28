import type { AccountDisputeHanko, AccountInput, AccountReplica, AccountState } from '../../../types/account';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { safeStringify } from '../../../protocol/serialization';
import { shortId } from '../../../support/logger';
import type { AccountInputSecurityContext } from './deadline-policy';
import {
  accountInputAck,
  accountInputDisputeHanko,
  accountInputProposal,
} from '../flush';
import { getAccountStateDomain } from '../helpers';
import { AccountInputEvidenceError } from '../../input/input-rejection';
import { MAX_PEER_PROOF_NONCE_STEP } from '../constants';
import { getMinimumSafeSettlementNonce } from '../../../protocol/settlement/operations';

export type ValidatedCounterpartyDisputeHanko = {
  hanko: string;
  nonce: number;
  hash: string;
  proofBodyHash: string;
  proposerIsLeft: boolean;
  usedPreviousBoard?: boolean;
};

export const hasStoredCounterpartyDispute = (account: AccountReplica): boolean => Boolean(
  account.counterpartyDisputeHash
  || account.counterpartyDisputeProofBodyHash
  || account.counterpartyDisputeProofNonce !== undefined,
);

export const advanceCounterpartyBoardHankoRefresh = (
  account: AccountReplica,
  certifiedBoard: AccountInputSecurityContext['counterpartyCertifiedBoard'],
  frameUsedPreviousBoard: boolean,
  validatedDisputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
): void => {
  if (!certifiedBoard || certifiedBoard.boardEpoch < 1 || frameUsedPreviousBoard) return;
  const disputeIsCurrent = validatedDisputeHanko
    ? !validatedDisputeHanko.usedPreviousBoard
    : !hasStoredCounterpartyDispute(account)
      || (account.counterpartyBoardHankoRefresh !== undefined
        && account.counterpartyBoardHankoRefresh.boardEpoch >= certifiedBoard.boardEpoch);
  if (!disputeIsCurrent) return;
  if (
    account.counterpartyBoardHankoRefresh
    && account.counterpartyBoardHankoRefresh.boardEpoch > certifiedBoard.boardEpoch
  ) {
    return;
  }
  account.counterpartyBoardHankoRefresh = {
    boardEpoch: certifiedBoard.boardEpoch,
    frameHeight: account.currentFrame.height,
    frameHash: account.currentFrame.stateHash.toLowerCase(),
  };
};

/** Whether the peer's board signed this hash. A replaced board counts only where the caller allows it. */
export const verifyCounterpartyHanko = async (
  securityContext: AccountInputSecurityContext,
  hanko: string,
  expectedHash: string,
  expectedEntityId: string,
  allowPreviousBoard: boolean,
): Promise<{ valid: boolean; usedPreviousBoard: boolean }> => {
  const registeredBoardHash = securityContext.counterpartyCertifiedBoard?.boardHash;
  const verified = await securityContext.verifyHanko(
    hanko,
    expectedHash,
    expectedEntityId,
    registeredBoardHash
      ? { registeredBoardHash, allowPreviousBoard }
      : { allowPreviousBoard },
  );
  const valid = verified.valid && verified.entityId?.toLowerCase() === expectedEntityId.toLowerCase();
  return { valid, usedPreviousBoard: valid && verified.usedPreviousBoard === true };
};

/** A dispute proof of this side for its board to sign. Its Hanko comes when the Entity frame commits. */
export const draftDisputeHanko = (
  state: AccountState,
  proofBodyHash: string,
  proofNonce: number,
  proposerIsLeft: boolean,
): AccountDisputeHanko => ({
  hash: createDisputeProofHashWithNonce(state, proofBodyHash, getAccountStateDomain(state), proofNonce, proposerIsLeft),
  proofBodyHash,
  proofNonce,
  proposerIsLeft,
});

/**
 * Replace the unsigned local dispute draft as one transition.
 *
 * A Hanko certifies one exact hash. Keeping the previous witness while
 * replacing its hash/body/nonce would make the Account state claim that an old
 * signature authorizes a new proof. Entity consensus attaches the replacement
 * witness only after the new draft reaches quorum.
 */
export const replaceLocalDisputeDraft = (
  account: AccountReplica,
  draft: AccountDisputeHanko,
): void => {
  delete account.currentDisputeProofHanko;
  account.currentDisputeHash = draft.hash;
  account.currentDisputeProofBodyHash = draft.proofBodyHash;
  account.currentDisputeProofNonce = draft.proofNonce;
  account.currentDisputeProofProposerIsLeft = draft.proposerIsLeft;
};

/**
 * Verify the peer witness against the exact Solidity dispute message.
 *
 * Verifying a peer-provided hash alone is unsafe: a valid signature over an
 * unrelated hash would look authentic off-chain but fail when submitted to
 * Depository.sol. Rebuilding the message here binds the Account, proof body,
 * domain and nonce before any witness is retained.
 */
export const validateCounterpartyDisputeHanko = async (
  account: AccountReplica,
  input: AccountInput,
  disputeHanko: ReturnType<typeof accountInputDisputeHanko>,
  context: string,
  securityContext: AccountInputSecurityContext,
  allowPreviousBoard = true,
): Promise<ValidatedCounterpartyDisputeHanko | undefined> => {
  if (!disputeHanko) return undefined;
  const invalid = (reason: string): AccountInputEvidenceError =>
    new AccountInputEvidenceError('ACCOUNT_INPUT_DISPUTE_HANKO_INVALID', `${context}:${reason}`);
  if (!disputeHanko.hanko) throw invalid('DISPUTE_HANKO_HANKO_MISSING');
  if (
    !/^0x[0-9a-fA-F]{64}$/.test(disputeHanko.hash)
    || !/^0x[0-9a-fA-F]{64}$/.test(disputeHanko.proofBodyHash)
    || !Number.isSafeInteger(disputeHanko.proofNonce)
    || disputeHanko.proofNonce < 0
    || disputeHanko.proofNonce >= Number.MAX_SAFE_INTEGER - 1
    || typeof disputeHanko.proposerIsLeft !== 'boolean'
  ) {
    throw invalid('DISPUTE_HANKO_SHAPE_INVALID');
  }

  // Every later proof and settlement nonce of ours goes above this one. A peer
  // free to name any nonce would spend the whole range with one message, and the
  // next frame, even one without a proof, would halt the Runtime.
  const highestNonce = Math.min(
    Number.MAX_SAFE_INTEGER - 2,
    getMinimumSafeSettlementNonce(account) + MAX_PEER_PROOF_NONCE_STEP,
  );
  if (disputeHanko.proofNonce > highestNonce) {
    throw invalid(`DISPUTE_HANKO_NONCE_SKIPS_AHEAD: received=${disputeHanko.proofNonce} highest=${highestNonce}`);
  }

  const expectedHash = createDisputeProofHashWithNonce(
    account.state,
    disputeHanko.proofBodyHash,
    getAccountStateDomain(account.state),
    disputeHanko.proofNonce,
    disputeHanko.proposerIsLeft,
  );
  if (String(disputeHanko.hash).toLowerCase() !== expectedHash.toLowerCase()) {
    throw invalid(`DISPUTE_HANKO_HASH_MISMATCH:${safeStringify({
      kind: input.kind,
      currentHeight: account.currentHeight,
      pendingHeight: account.pendingFrame?.height ?? null,
      inputHeight: accountInputAck(input)?.height ?? null,
      newFrameHeight: accountInputProposal(input)?.frame.height ?? null,
      localNonce: account.proofHeader.nextProofNonce,
      signedNonce: disputeHanko.proofNonce,
      proofBodyHash: disputeHanko.proofBodyHash,
      expected: expectedHash,
      received: disputeHanko.hash,
      from: shortId(input.fromEntityId),
      to: shortId(input.toEntityId),
    })}`);
  }

  const { valid, usedPreviousBoard } = await verifyCounterpartyHanko(
    securityContext,
    disputeHanko.hanko,
    expectedHash,
    input.fromEntityId,
    allowPreviousBoard,
  );
  if (!valid) throw invalid('DISPUTE_HANKO_HANKO_INVALID');

  return {
    hanko: disputeHanko.hanko,
    nonce: disputeHanko.proofNonce,
    hash: expectedHash,
    proofBodyHash: disputeHanko.proofBodyHash,
    proposerIsLeft: disputeHanko.proposerIsLeft,
    ...(usedPreviousBoard ? { usedPreviousBoard: true } : {}),
  };
};

export const storeCounterpartyDisputeHanko = (
  account: AccountReplica,
  disputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
): void => {
  if (!disputeHanko) return;
  account.counterpartyDisputeProofHanko = disputeHanko.hanko;
  account.counterpartyDisputeProofNonce = disputeHanko.nonce;
  account.counterpartyDisputeProofProposerIsLeft = disputeHanko.proposerIsLeft;
  account.counterpartyDisputeHash = disputeHanko.hash;
  account.counterpartyDisputeProofBodyHash = disputeHanko.proofBodyHash;
};

type DisputeProofRank = Readonly<{ nonce: number; proposerIsLeft?: boolean | undefined }>;

/** Where the last proof that we signed stands on chain. */
export const ownDisputeProofRank = (account: AccountReplica): DisputeProofRank => ({
  nonce: Number(account.currentDisputeProofNonce ?? 0),
  proposerIsLeft: account.currentDisputeProofProposerIsLeft,
});

/** Where the last proof that the peer signed for us stands on chain. */
export const peerDisputeProofRank = (account: AccountReplica): DisputeProofRank => ({
  nonce: Number(account.counterpartyDisputeProofNonce ?? 0),
  proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft,
});

export const beatsDisputeProof = (incoming: DisputeProofRank, existing: DisputeProofRank): boolean =>
  incoming.nonce > existing.nonce
  || (incoming.nonce === existing.nonce && incoming.proposerIsLeft === true && existing.proposerIsLeft === false);

/** Why this peer proof, or its absence, does not cover a state with the expected proof body. */
export const getDisputeHankoRequirementError = (
  account: AccountReplica,
  expectedProofBodyHash: string | undefined,
  disputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  mustBeatOwnProof = true,
): string | undefined => {
  if (!expectedProofBodyHash) {
    return disputeHanko ? 'DISPUTE_HANKO_UNEXPECTED_WITHOUT_LOCAL_PROOF' : undefined;
  }
  const expectedBody = expectedProofBodyHash.toLowerCase();
  const jNonce = Number(account.state.jNonce ?? 0);
  const {
    counterpartyDisputeProofBodyHash: previousBody,
    counterpartyDisputeProofNonce: previousNonce,
    counterpartyDisputeProofProposerIsLeft: previousIsLeft,
  } = account;
  if (disputeHanko) {
    const { nonce, proposerIsLeft, proofBodyHash } = disputeHanko;
    if (nonce <= jNonce) {
      return `DISPUTE_HANKO_NONCE_ALREADY_FINALIZED: received=${nonce} jNonce=${jNonce}`;
    }
    if (previousNonce !== undefined && nonce < previousNonce) {
      return `DISPUTE_HANKO_NONCE_REGRESSION: received=${nonce} previous=${previousNonce}`;
    }
    if (nonce === previousNonce && previousIsLeft === true && !proposerIsLeft) {
      return `DISPUTE_HANKO_NONCE_REGRESSION: received=(${nonce},${String(proposerIsLeft)}) previous=(${previousNonce},${String(previousIsLeft)})`;
    }
    if (nonce === previousNonce && previousBody !== undefined && proofBodyHash.toLowerCase() !== previousBody.toLowerCase()) {
      return `DISPUTE_HANKO_NONCE_REUSE: nonce=${nonce}`;
    }
    if (proofBodyHash.toLowerCase() !== expectedBody) {
      return `DISPUTE_HANKO_PROOFBODY_MISMATCH: expected=${expectedProofBodyHash} received=${proofBodyHash}`;
    }
  }
  // Security invariant (Account.sol:1392-1398): if we already signed a live
  // dispute proof for a different body, the peer holds that signature and can
  // start a dispute on-chain with it. Reject any new body unless the peer's
  // incoming dispute proof strictly supersedes our live local proof on-chain
  // (higher nonce, or equal nonce with LEFT beating RIGHT).
  const ownBody = account.currentDisputeProofBodyHash;
  const own = ownDisputeProofRank(account);
  if (mustBeatOwnProof && ownBody !== undefined && own.nonce > jNonce && expectedBody !== ownBody.toLowerCase()) {
    if (!disputeHanko) return `DISPUTE_HANKO_REQUIRED_TO_SUPERSEDE_LOCAL_PROOF: localNonce=${own.nonce}`;
    if (!beatsDisputeProof(disputeHanko, own)) {
      return `DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF: received=(${disputeHanko.nonce},${String(disputeHanko.proposerIsLeft)}) local=(${own.nonce},${String(own.proposerIsLeft)})`;
    }
  }
  if (!disputeHanko && (expectedBody !== previousBody?.toLowerCase() || Number(previousNonce ?? 0) <= jNonce)) {
    return `DISPUTE_HANKO_REQUIRED: proofBodyHash=${expectedProofBodyHash} jNonce=${jNonce}`;
  }
  return undefined;
};
