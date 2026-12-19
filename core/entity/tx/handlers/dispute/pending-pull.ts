import { assertAccountFrameHash } from '../../../../account/consensus/frame/hash';
import { hashAccountInputFrameCertificate } from '../../../../account/consensus/frame/certificate';
import { requireCertifiedAccountFrameProposal } from '../../../../account/consensus/frame/phase-views';
import { reuseCertifiedDisputeHanko } from '../../../../account/consensus/dispute/proof-views';
import { getPullLockAdmissionError } from '../../../../account/tx/handlers/settlement/pull';
import { validatePendingAccountProposal } from '../../../../account/validation/pending-proposal-validation';
import { verifyHankoForHash } from '../../../../hanko/signing';
import { createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import type { AccountReplica, AccountTx } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { normalizeEntityRef } from '../../account-key';

// Only the peer holds an enforceable signature on our unacknowledged opening.
// Verify the exact local proposal before freeze discards it. A different order
// on this Account must never turn a valid local dispute into a wait.
export async function requiresPeerPullStart(
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  peer: string,
  routeId: string | undefined,
): Promise<boolean> {
  const input = account.pendingAccountInput;
  if (!input) return false;
  // Generic preparation has no route filter. It must not erase the proposal
  // and make the older peer proof usable before the sibling request arrives.
  const found = input.proposal.frame.accountTxs.some(
    tx => tx.type === 'cross_pull_lock' && matchesHubOpening(state, account, peer, routeId, tx),
  );
  if (!found) return false;
  await verifyLocalProposal(env, state, account, input, peer);
  return true;
}

function matchesHubOpening(
  state: EntityState,
  account: AccountReplica,
  peer: string,
  routeId: string | undefined,
  lock: Extract<AccountTx, { type: 'cross_pull_lock' }>,
): boolean {
  const binding = lock.data.crossJurisdiction;
  if (!binding || (routeId !== undefined && binding.orderId !== routeId)) return false;
  const route = state.crossJurisdictionSwaps?.get(binding.orderId);
  if (!route?.sourcePull || !route.targetPull) return false;
  const self = normalizeEntityRef(state.entityId);
  const source = self === route.source.counterpartyEntityId && peer === route.source.entityId;
  if (!source && !(self === route.target.entityId && peer === route.target.counterpartyEntityId)) return false;
  const pull = source ? route.sourcePull : route.targetPull;
  if (account.state.pulls?.has(pull.pullId)) return false;
  if (
    binding.routeHash !== route.routeHash ||
    lock.data.pullId !== pull.pullId ||
    lock.data.tokenId !== pull.tokenId ||
    lock.data.amount !== pull.signedAmount ||
    lock.data.deadline !== pull.deadline ||
    lock.data.fullHash !== pull.fullHash ||
    lock.data.partialRoot !== pull.partialRoot ||
    binding.leg !== (source ? 'source' : 'target') ||
    getPullLockAdmissionError(account.state, lock)
  ) {
    throw haltRuntimeFailure('DISPUTE_PENDING_PULL_MISMATCH');
  }
  return true;
}

async function verifyLocalProposal(
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  input: NonNullable<AccountReplica['pendingAccountInput']>,
  peer: string,
): Promise<void> {
  const { pendingFrame, proofHeader } = account;
  validatePendingAccountProposal(
    { state: account.state, pendingFrame, pendingAccountInput: input, proofHeader },
    'dispute.pendingPull',
  );
  const { frame, frameHanko, disputeHanko: proof } = requireCertifiedAccountFrameProposal(input.proposal);
  assertAccountFrameHash(frame, 'DISPUTE_PENDING_FRAME_HASH_MISMATCH');
  const self = state.entityId;
  const local =
    proof &&
    reuseCertifiedDisputeHanko(account, proof.proofBodyHash, self === account.state.leftEntity, account.state.jNonce);
  if (
    !proof ||
    !local ||
    input.fromEntityId !== self ||
    input.toEntityId !== peer ||
    frame.height !== account.currentHeight + 1 ||
    proof.proposerIsLeft !== local.proposerIsLeft ||
    proof.proofNonce !== local.proofNonce ||
    proof.hanko !== local.hanko ||
    proof.hash !== local.hash ||
    proof.hash !==
      createDisputeProofHashWithNonce(
        account.state,
        proof.proofBodyHash,
        input.domain,
        proof.proofNonce,
        proof.proposerIsLeft,
      )
  ) {
    throw haltRuntimeFailure('DISPUTE_PENDING_PROOF_MISMATCH');
  }
  const frameHash = hashAccountInputFrameCertificate(input, frame.height, frame.stateHash);
  const authority = { observerState: state };
  if (
    !(await verifyHankoForHash(frameHanko, frameHash, self, env, authority)).valid ||
    !(await verifyHankoForHash(proof.hanko, proof.hash, self, env, authority)).valid
  ) {
    throw haltRuntimeFailure('DISPUTE_PENDING_HANKO_INVALID');
  }
}
