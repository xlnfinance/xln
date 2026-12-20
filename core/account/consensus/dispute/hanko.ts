import type { AccountInput, AccountReplica } from '../../../types/account';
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
  frameHeight: number,
  frameHash: string,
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
    frameHeight,
    frameHash: frameHash.toLowerCase(),
  };
};

const verifyDisputeHankoAuthority = async (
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
  const valid = Boolean(
    verified.valid && verified.entityId?.toLowerCase() === expectedEntityId.toLowerCase(),
  );
  return { valid, usedPreviousBoard: valid && verified.usedPreviousBoard === true };
};

export type LocalDisputeDraft = {
  hash: string;
  nonce: number;
  proofBodyHash: string;
  proposerIsLeft: boolean;
};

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
  draft: LocalDisputeDraft,
): void => {
  delete account.currentDisputeProofHanko;
  account.currentDisputeHash = draft.hash;
  account.currentDisputeProofBodyHash = draft.proofBodyHash;
  account.currentDisputeProofNonce = draft.nonce;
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
  if (!disputeHanko.hanko) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
      `${context}:DISPUTE_HANKO_HANKO_MISSING`,
    );
  }
  if (
    !/^0x[0-9a-fA-F]{64}$/.test(disputeHanko.hash)
    || !/^0x[0-9a-fA-F]{64}$/.test(disputeHanko.proofBodyHash)
    || !Number.isSafeInteger(disputeHanko.proofNonce)
    || disputeHanko.proofNonce < 0
    || disputeHanko.proofNonce >= Number.MAX_SAFE_INTEGER - 1
    || typeof disputeHanko.proposerIsLeft !== 'boolean'
  ) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
      `${context}:DISPUTE_HANKO_SHAPE_INVALID`,
    );
  }

  // Every later proof and settlement nonce of ours goes above this one. A peer
  // free to name any nonce would spend the whole range with one message, and the
  // next frame, even one without a proof, would halt the Runtime.
  const highestNonce = Math.min(
    Number.MAX_SAFE_INTEGER - 2,
    getMinimumSafeSettlementNonce(account) + MAX_PEER_PROOF_NONCE_STEP,
  );
  if (disputeHanko.proofNonce > highestNonce) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
      `${context}:DISPUTE_HANKO_NONCE_SKIPS_AHEAD: received=${disputeHanko.proofNonce} highest=${highestNonce}`,
    );
  }

  const expectedHash = createDisputeProofHashWithNonce(
    account.state,
    disputeHanko.proofBodyHash,
    getAccountStateDomain(account.state),
    disputeHanko.proofNonce,
    disputeHanko.proposerIsLeft,
  );
  if (String(disputeHanko.hash).toLowerCase() !== expectedHash.toLowerCase()) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
      `${context}:DISPUTE_HANKO_HASH_MISMATCH:${safeStringify({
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
      })}`,
    );
  }

  const { valid, usedPreviousBoard } = await verifyDisputeHankoAuthority(
    securityContext,
    disputeHanko.hanko,
    expectedHash,
    input.fromEntityId,
    allowPreviousBoard,
  );
  if (!valid) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID',
      `${context}:DISPUTE_HANKO_HANKO_INVALID`,
    );
  }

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

export type LocalIssuedDisputeProof = Readonly<{
  proofBodyHash?: string | undefined;
  nonce?: number | undefined;
  proposerIsLeft?: boolean | undefined;
}>;

export const beatsDisputeProof = (
  incoming: Readonly<{ nonce: number; proposerIsLeft: boolean }>,
  existing: Readonly<{ nonce: number; proposerIsLeft?: boolean | undefined }>,
): boolean =>
  incoming.nonce > existing.nonce
  || (incoming.nonce === existing.nonce && incoming.proposerIsLeft && existing.proposerIsLeft === false);

export const getDisputeHankoRequirementError = (
  expectedProofBodyHash: string | undefined,
  previousCounterpartyProofBodyHash: string | undefined,
  previousCounterpartyProofNonce: number | undefined,
  jNonce: number,
  disputeHanko: ValidatedCounterpartyDisputeHanko | undefined,
  localIssuedProof?: LocalIssuedDisputeProof,
  previousCounterpartyProofProposerIsLeft?: boolean | undefined,
): string | undefined => {
  if (!expectedProofBodyHash) {
    return disputeHanko ? 'DISPUTE_HANKO_UNEXPECTED_WITHOUT_LOCAL_PROOF' : undefined;
  }
  if (disputeHanko && disputeHanko.nonce <= jNonce) {
    return `DISPUTE_HANKO_NONCE_ALREADY_FINALIZED: received=${disputeHanko.nonce} jNonce=${jNonce}`;
  }
  if (
    disputeHanko
    && previousCounterpartyProofNonce !== undefined
    && disputeHanko.nonce < previousCounterpartyProofNonce
  ) {
    return `DISPUTE_HANKO_NONCE_REGRESSION: received=${disputeHanko.nonce} previous=${previousCounterpartyProofNonce}`;
  }
  if (
    disputeHanko
    && previousCounterpartyProofNonce !== undefined
    && disputeHanko.nonce === previousCounterpartyProofNonce
    && previousCounterpartyProofProposerIsLeft === true
    && !disputeHanko.proposerIsLeft
  ) {
    return `DISPUTE_HANKO_NONCE_REGRESSION: received=(${disputeHanko.nonce},${String(disputeHanko.proposerIsLeft)}) previous=(${previousCounterpartyProofNonce},${String(previousCounterpartyProofProposerIsLeft)})`;
  }
  if (
    disputeHanko
    && previousCounterpartyProofNonce !== undefined
    && disputeHanko.nonce === previousCounterpartyProofNonce
    && previousCounterpartyProofBodyHash !== undefined
    && disputeHanko.proofBodyHash.toLowerCase() !== previousCounterpartyProofBodyHash.toLowerCase()
  ) {
    return `DISPUTE_HANKO_NONCE_REUSE: nonce=${disputeHanko.nonce}`;
  }
  if (disputeHanko && disputeHanko.proofBodyHash.toLowerCase() !== expectedProofBodyHash.toLowerCase()) {
    return `DISPUTE_HANKO_PROOFBODY_MISMATCH: expected=${expectedProofBodyHash} received=${disputeHanko.proofBodyHash}`;
  }
  // Security invariant (Account.sol:1392-1398): if we already signed a live
  // dispute proof for a different body, the peer holds that signature and can
  // start a dispute on-chain with it. Reject any new body unless the peer's
  // incoming dispute proof strictly supersedes our live local proof on-chain
  // (higher nonce, or equal nonce with LEFT beating RIGHT).
  const localNonce = localIssuedProof?.nonce;
  const localConflicts =
    localIssuedProof?.proofBodyHash !== undefined
    && localNonce !== undefined
    && localNonce > jNonce
    && expectedProofBodyHash.toLowerCase() !== localIssuedProof.proofBodyHash.toLowerCase();
  if (localConflicts) {
    if (!disputeHanko) {
      return `DISPUTE_HANKO_REQUIRED_TO_SUPERSEDE_LOCAL_PROOF: localNonce=${localNonce}`;
    }
    if (!beatsDisputeProof(disputeHanko, { nonce: localNonce, proposerIsLeft: localIssuedProof.proposerIsLeft })) {
      return `DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF: received=(${disputeHanko.nonce},${String(disputeHanko.proposerIsLeft)}) local=(${localNonce},${String(localIssuedProof.proposerIsLeft)})`;
    }
  }
  const proofChanged = expectedProofBodyHash.toLowerCase()
    !== previousCounterpartyProofBodyHash?.toLowerCase();
  const proofNonceConsumed = Number(previousCounterpartyProofNonce ?? 0) <= jNonce;
  if ((proofChanged || proofNonceConsumed) && !disputeHanko) {
    return `DISPUTE_HANKO_REQUIRED: proofBodyHash=${expectedProofBodyHash} jNonce=${jNonce}`;
  }
  return undefined;
};
