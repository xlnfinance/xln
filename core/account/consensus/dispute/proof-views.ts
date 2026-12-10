import type { AccountDisputeHanko, AccountReplica } from '../../../types/account';

export type LocalCertifiedDisputeProof = AccountReplica & {
  currentDisputeHash: string;
  currentDisputeProofBodyHash: string;
  currentDisputeProofNonce: number;
  currentDisputeProofProposerIsLeft: boolean;
  currentDisputeProofHanko: string;
};

const hasTrimmedNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const hasNonce = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const hasNonNegativeNonce = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const hasLocalCertifiedDisputeProof = (
  account: AccountReplica,
): account is LocalCertifiedDisputeProof =>
  typeof account === 'object' &&
  account !== null &&
  hasTrimmedNonEmptyString(account.currentDisputeHash) &&
  hasTrimmedNonEmptyString(account.currentDisputeProofBodyHash) &&
  hasNonce(account.currentDisputeProofNonce) &&
  typeof account.currentDisputeProofProposerIsLeft === 'boolean' &&
  hasTrimmedNonEmptyString(account.currentDisputeProofHanko);

export const reuseCertifiedDisputeHanko = (
  account: AccountReplica,
  proofBodyHash: string,
  proposerIsLeft: boolean,
  jNonce: number,
): AccountDisputeHanko | undefined => {
  if (
    !hasLocalCertifiedDisputeProof(account) ||
    !hasTrimmedNonEmptyString(proofBodyHash) ||
    typeof proposerIsLeft !== 'boolean' ||
    !hasNonNegativeNonce(jNonce) ||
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
