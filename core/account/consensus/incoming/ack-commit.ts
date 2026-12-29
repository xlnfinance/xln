import type { AccountAckFrame, AccountFrame, AccountReplica } from '../../../types/account';
import { createStructuredLogger, shortHash, shortId } from '../../../support/logger';
import { AccountInputEvidenceError } from '../../input/input-rejection';
import { accountInputAck, accountInputProposal } from '../flush';
import {
  getDisputeHankoRequirementError,
  ownDisputeProofRank,
  peerDisputeProofRank,
  type ValidatedCounterpartyDisputeHanko,
  validateCounterpartyDisputeHanko,
  verifyCounterpartyHanko,
} from '../dispute/hanko';
import { commitAccountFrameTransition } from '../frame/commit-transition';
import { preparedCommitKey, takePreparedProposalCommit } from '../proposal/prepared-commit';
import { publishAccountOverlay } from '../../state/candidate-overlay';
import { assertLiveCommitMatchesFrame } from './commit-root';
import { countOp } from '../../../support/performance/op-counters';
import { timePerfPhase } from '../../../support/performance/profile';
import { installCertifiedAccountFrame, queueAutoRebalance } from '../frame/committed-envelope';
import { isPendingBelowOwnProof, withdrawRefusedFrame } from './refused-frame';
import type { AccountInputSession } from './session';

const ackLog = createStructuredLogger('account.ack');

const invalidAck = (reason: string): AccountInputEvidenceError =>
  new AccountInputEvidenceError('ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID', reason);

const sameHash = (left: string, right: string | undefined): boolean => left.toLowerCase() === right?.toLowerCase();

const localIsLeft = (account: AccountReplica): boolean =>
  sameHash(account.proofHeader.fromEntity, account.state.leftEntity);

/** The peer signed our committed head above our pending frame: it refused that frame, and its answer may be lost. */
const refusesPendingFrame = (account: AccountReplica, dispute: ValidatedCounterpartyDisputeHanko): boolean =>
  account.pendingFrame !== undefined && !dispute.usedPreviousBoard
  && dispute.nonce > Math.max(peerDisputeProofRank(account).nonce, ownDisputeProofRank(account).nonce);

/**
 * The proof that we hold, or an older one of this same state. After a refusal we hold a newer proof, and
 * the peer's next frame still carries its older ACK proof: it adds nothing and is no conflict. Nor is a
 * refusal below our own later one.
 */
const addsNoProof = (account: AccountReplica, dispute: ValidatedCounterpartyDisputeHanko): boolean => {
  const stored = peerDisputeProofRank(account).nonce;
  return sameHash(dispute.proofBodyHash, account.counterpartyDisputeProofBodyHash) && (
    dispute.nonce === stored
      ? sameHash(dispute.hash, account.counterpartyDisputeHash)
        && dispute.nonce === account.counterpartyDisputeProofNonce
        && dispute.proposerIsLeft === account.counterpartyDisputeProofProposerIsLeft
      : dispute.nonce < stored
        || (account.pendingFrame !== undefined && dispute.nonce <= ownDisputeProofRank(account).nonce)
  );
};

const acceptRepeatedAck = async (
  session: AccountInputSession,
  ack: AccountAckFrame,
  dispute: ValidatedCounterpartyDisputeHanko | undefined,
): Promise<void> => {
  const { account, input, securityContext } = session;
  const currentHash = account.currentFrame?.stateHash;
  if (!currentHash || !sameHash(ack.frameHash, currentHash)) throw invalidAck('ACK current frameHash mismatch');
  // It is verified below, never compared. A peer that refused our frame may have signed this head once
  // more, and another quorum of its board gives other bytes.
  if (!ack.frameHanko) throw invalidAck('ACK current Hanko missing');
  const refusal = dispute && refusesPendingFrame(account, dispute) ? dispute : undefined;
  if (dispute && !refusal && !addsNoProof(account, dispute)) throw invalidAck('ACK current dispute Hanko conflict');
  const { valid } = await verifyCounterpartyHanko(securityContext, ack.frameHanko, currentHash, input.fromEntityId, true);
  if (!valid) throw invalidAck('ACK current Hanko invalid');
  if (!refusal) return;
  // First the refusal, then the frame that counts from it.
  const withdrawal = withdrawRefusedFrame(session, refusal, true);
  if (!withdrawal) throw invalidAck('ACK current dispute Hanko conflict');
  session.withdrawal = withdrawal;
};

/** The ACK signs the frame just below our head. */
export const requireImmediatePredecessorAck = async (
  { account, input, securityContext }: Pick<AccountInputSession, 'account' | 'input' | 'securityContext'>,
  ack: AccountAckFrame,
): Promise<void> => {
  const expectedHash = account.currentFrame?.prevFrameHash;
  if (!expectedHash || !sameHash(ack.frameHash, expectedHash)) {
    throw invalidAck('ACK immediate predecessor frameHash mismatch');
  }
  if (!ack.frameHanko) throw invalidAck('Missing ACK immediate predecessor Hanko');
  const { valid } = await verifyCounterpartyHanko(securityContext, ack.frameHanko, expectedHash, input.fromEntityId, true);
  if (!valid) throw invalidAck('ACK immediate predecessor Hanko invalid');
};

const verifyPendingAckCertificate = async (
  { account, securityContext }: AccountInputSession,
  pendingFrame: AccountFrame,
  ack: AccountAckFrame,
  dispute: ValidatedCounterpartyDisputeHanko | undefined,
): Promise<{ counterpartyHanko: string; usedPreviousBoard: boolean }> => {
  if (isPendingBelowOwnProof(account)) throw invalidAck('ACK_FOR_FRAME_BELOW_OWN_REFUSAL');
  if (dispute) {
    const expectedProposerIsLeft = localIsLeft(account);
    if (dispute.proposerIsLeft !== expectedProposerIsLeft) {
      throw invalidAck(
        `DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH: expected=${String(expectedProposerIsLeft)} received=${String(dispute.proposerIsLeft)}`,
      );
    }
    const localNonce = ownDisputeProofRank(account).nonce;
    // The hash covers nonce, proposer side and body: at our own nonce the peer must sign our very proof.
    const signsOurProof = sameHash(dispute.hash, account.currentDisputeHash);
    if (localNonce > Number(account.state.jNonce ?? 0) && dispute.nonce <= localNonce && !signsOurProof) {
      throw invalidAck(
        `DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF: received=${dispute.nonce} local=${localNonce}`,
      );
    }
  }
  const hankoError = getDisputeHankoRequirementError(account, account.currentDisputeProofBodyHash, dispute);
  if (hankoError) throw invalidAck(hankoError);

  const frameHash = pendingFrame.stateHash;
  if (!sameHash(ack.frameHash, frameHash)) {
    throw invalidAck(`ACK frameHash mismatch: got ${ack.frameHash}, expected ${frameHash}`);
  }
  const { frameHanko } = ack;
  if (!frameHanko) throw invalidAck('Missing ACK hanko');
  // An ACK is the second half of the certificate for an already-authored
  // pending frame, not authority to propose fresh financial movement. A lost
  // ACK may cross a board rotation; rejecting its exact previous-board Hanko
  // would strand the proposer, so we accept previous-board grace here while
  // letting usedPreviousBoard keep counterpartyBoardHankoRefresh armed.
  const { valid, usedPreviousBoard } = await timePerfPhase(
    'account.verify.ackHanko',
    () => verifyCounterpartyHanko(securityContext, frameHanko, frameHash, account.proofHeader.toEntity, true),
  );
  if (!valid) throw invalidAck('Invalid ACK hanko signature');
  return { counterpartyHanko: frameHanko, usedPreviousBoard };
};

const applyPendingFrameTransactions = async (
  { context, account, candidateEffects }: AccountInputSession,
  pendingFrame: AccountFrame,
): Promise<readonly string[]> => {
  const prepared = takePreparedProposalCommit(
    preparedCommitKey(account, pendingFrame.stateHash),
    account.state,
    account.status,
  );
  if (prepared) {
    // Only the bilateral transition is replayed. Everything Entity-private on
    // the live replica (shadow, dispute draft, proof nonce) kept moving while
    // the ACK was outstanding and stays as it is.
    publishAccountOverlay(account, { ...account, state: prepared.state });
    assertLiveCommitMatchesFrame(
      account,
      pendingFrame.accountStateRoot,
      'proposer',
      pendingFrame.height,
      undefined,
      prepared.accountStateRoot,
    );
    countOp('account.ack.preparedCommit');
  }
  const committed = prepared ?? await commitAccountFrameTransition({
    context,
    account,
    frame: pendingFrame,
    proposerIsLeft: localIsLeft(account),
    role: 'proposer/commit',
  });
  candidateEffects.push(...committed.candidateEffects);
  return committed.ownLocksEnded;
};

const commitPendingFrame = async (
  session: AccountInputSession,
  pendingFrame: AccountFrame,
  ack: AccountAckFrame,
  dispute: ValidatedCounterpartyDisputeHanko | undefined,
): Promise<void> => {
  const { account, events } = session;
  const certificate = await verifyPendingAckCertificate(session, pendingFrame, ack, dispute);
  ackLog.debug('frame.commit', {
    height: pendingFrame.height,
    txs: pendingFrame.accountTxs.map(tx => tx.type),
    state: shortHash(pendingFrame.stateHash),
  });
  const ownLocksEnded = await applyPendingFrameTransactions(session, pendingFrame);
  installCertifiedAccountFrame(session, pendingFrame, {
    ...certificate,
    proposerIsLeft: localIsLeft(account),
    committedViaNewFrame: false,
    ownLocksEnded,
    dispute,
  });
  delete account.pendingFrame;
  delete account.pendingAccountInput;
  if (account.lastOutboundAckFrame && account.lastOutboundAckFrame.height < pendingFrame.height) {
    delete account.lastOutboundAckFrame;
  }
  account.rollbackCount = Math.max(0, account.rollbackCount - 1);
  if (account.rollbackCount === 0) delete account.lastRollbackFrameHash;
  events.push(`✅ Frame ${ack.height} confirmed and committed`);
  // Entity consensus owns proposal flushing; ACK commit never creates a second
  // proposal path while the parent frame is still being finalized.
  queueAutoRebalance(session, 'ACK');
};

/**
 * An ACK names a frame that we hold: the one in flight, the current one or one before it. Any other is
 * refused with the frame beside it, as Rust does, whatever that frame says.
 */
export const handleAccountAck = async (session: AccountInputSession): Promise<void> => {
  const { account, input, securityContext, events } = session;
  const ack = accountInputAck(input);
  if (!ack) return;
  const dispute = await validateCounterpartyDisputeHanko(
    account, input, ack.disputeHanko, 'ACCOUNT_ACK', securityContext,
  );
  const currentHeight = Number(account.currentHeight ?? 0);
  if (ack.height < currentHeight - 1) {
    events.push(`ℹ️ Ignored stale ACK ${ack.height} (current=${currentHeight})`);
    countOp('account.ack.staleIgnored');
    ackLog.debug('frame.stale_ignored', { height: ack.height, currentHeight, from: shortId(input.fromEntityId) });
    // An ancestor ACK cannot identify or mutate any live proposal. At-least-once
    // transport may deliver it after several newer frames have committed, so it
    // is a deterministic no-op. A bundled fresh proposal still continues.
    return;
  }
  if (!accountInputProposal(input) && currentHeight > 1 && ack.height === currentHeight - 1) {
    // The dispute witness was fully authenticated above, but belongs to the
    // predecessor and must not replace current Account dispute evidence.
    return requireImmediatePredecessorAck(session, ack);
  }
  if (currentHeight > 0 && ack.height === currentHeight) return acceptRepeatedAck(session, ack, dispute);
  const { pendingFrame } = account;
  if (pendingFrame && ack.height === pendingFrame.height) return commitPendingFrame(session, pendingFrame, ack, dispute);
  throw new AccountInputEvidenceError(
    'ACCOUNT_INPUT_ACK_UNMATCHED',
    `Unmatched ACK: height=${ack.height} pending=${pendingFrame?.height ?? 'none'}`,
  );
};
