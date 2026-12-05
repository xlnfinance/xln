import type { AccountDisputeHanko, AccountReplica } from '../../../types/account';
import { hasNonEmptyString } from '../../../support/boundary-guards';

export type LocalCertifiedDisputeProof = AccountReplica & {
  currentDisputeHash: string;
  currentDisputeProofBodyHash: string;
  currentDisputeProofNonce: number;
  currentDisputeProofProposerIsLeft: boolean;
  currentDisputeProofHanko: string;
};

const hasNonce = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const hasLocalCertifiedDisputeProof = (
  account: AccountReplica,
): account is LocalCertifiedDisputeProof => hasNonEmptyString(account.currentDisputeHash)
  && hasNonEmptyString(account.currentDisputeProofBodyHash)
  && hasNonce(account.currentDisputeProofNonce)
  && typeof account.currentDisputeProofProposerIsLeft === 'boolean'
  && hasNonEmptyString(account.currentDisputeProofHanko);

export const reuseCertifiedDisputeHanko = (
  account: AccountReplica,
  proofBodyHash: string,
  proposerIsLeft: boolean,
  jNonce: number,
): AccountDisputeHanko | undefined => {
  if (
    !hasLocalCertifiedDisputeProof(account) ||
    account.currentDisputeProofBodyHash.toLowerCase() !== proofBodyHash.toLowerCase() ||
    account.currentDisputeProofProposerIsLeft !== proposerIsLeft ||
    account.currentDisputeProofNonce <= jNonce
  ) return undefined;
  return {
    hanko: account.currentDisputeProofHanko,
    hash: account.currentDisputeHash,
    proofBodyHash: account.currentDisputeProofBodyHash,
    proofNonce: account.currentDisputeProofNonce,
    proposerIsLeft,
  };
};
