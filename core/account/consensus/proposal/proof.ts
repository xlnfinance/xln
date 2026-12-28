import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { AccountDisputeHanko, AccountReplica } from '../../../types/account';
import { AccountDisputeProofBudgetError } from '../../../protocol/dispute/proof-builder';
import {
  buildAccountProofBodyFromJurisdictions,
  isEntityId32,
  type AccountJurisdictionView,
} from '../helpers';
import type { ProposeAccountFrameRejected } from '../types';
import { proposeAccountFrameRejected } from '../result';
import { draftDisputeHanko, ownDisputeProofRank, peerDisputeProofRank, replaceLocalDisputeDraft } from '../dispute/hanko';
import { reuseCertifiedDisputeHanko } from '../dispute/proof-views';
import { AccountNonceExhaustedError, getMinimumSafeSettlementNonce } from '../../../protocol/settlement/operations';

/** The proof for the state after our frame: our certified one while it still covers that state, else a new draft. */
const buildProposalProof = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  candidate: AccountReplica,
): AccountDisputeHanko => {
  const { state } = candidate;
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(jurisdictions, candidate);
  const proposerIsLeft = account.proofHeader.fromEntity.toLowerCase() === state.leftEntity.toLowerCase();
  const certified = ownDisputeProofRank(account).nonce > peerDisputeProofRank(account).nonce
    ? reuseCertifiedDisputeHanko(account, proofBodyHash, proposerIsLeft, Number(state.jNonce ?? 0))
    : undefined;
  return certified
    ?? draftDisputeHanko(state, proofBodyHash, getMinimumSafeSettlementNonce(candidate), proposerIsLeft);
};

export const prepareProposalProof = (
  jurisdictions: AccountJurisdictionView,
  account: AccountReplica,
  candidate: AccountReplica,
): AccountDisputeHanko | ProposeAccountFrameRejected => {
  if (!isEntityId32(candidate.state.leftEntity) || !isEntityId32(candidate.state.rightEntity)) {
    return proposeAccountFrameRejected(
      `INVALID_ACCOUNT_ENTITY_ID: left=${String(candidate.state.leftEntity)} ` +
        `right=${String(candidate.state.rightEntity)}`,
    );
  }
  let proof: AccountDisputeHanko;
  try {
    proof = buildProposalProof(jurisdictions, account, candidate);
  } catch (error) {
    if (error instanceof AccountDisputeProofBudgetError || error instanceof AccountNonceExhaustedError) {
      return proposeAccountFrameRejected(error.message);
    }
    // Failure here is an invariant fault, not a rejected user transaction:
    // committing without the promised recovery proof would make funds unsafe.
    throw haltRuntimeFailure("DISPUTE_PROOF_BUILD_FAILED", `DISPUTE_PROOF_BUILD_FAILED: ${(error as Error).message}`, error);
  }
  // Account consensus is deliberately signer-blind. It commits the exact
  // hashes that require authority; Entity consensus later creates either a
  // single-validator or quorum Hanko and certifies the Account output. Keeping one
  // path prevents single-signer accounts from having stronger privileges than
  // otherwise identical multi-validator entities.
  if (!proof.hanko) {
    replaceLocalDisputeDraft(account, proof);
    replaceLocalDisputeDraft(candidate, proof);
  }
  return proof;
};
