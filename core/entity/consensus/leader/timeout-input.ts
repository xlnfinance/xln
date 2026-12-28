import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { signAccountFrame, verifyAccountSignature } from '../../../account/crypto';
import { shortId } from '../../../support/logger';
import {
  cloneIsolatedEntityLeaderCertificate,
  cloneIsolatedEntityLeaderTimeoutVote,
} from '../../state/input-clone';
import type { EntityLeaderTimeoutVote } from '../../types';
import {
  assertEntityLeaderVoteMatchesState,
  buildEntityLeaderCertificate,
  getReplicaProposalLeader,
  hashEntityLeaderVoteBody,
  isLocalEntityLeaderTimeoutVote,
  leaderVoteCollectionKey,
} from './index';
import { rejectEntityConsensusInput, type ApplyEntityInputContext, type ApplyEntityInputResult } from '../input/types';

import {
  selectPreparedFrameFromCertificate,
  type SelectedPreparedEvidence,
} from './certificates';
import { cloneEntityBftQC } from './bft-votes';
import { effectiveProposalView } from './bft-round';
import { entityLog } from '../entity-log';
import { calculateQuorumPower } from '../replica-validation';
import { getNextAuthority, isLeaderCertificateValid } from '../authority/board-activation';

const broadcastLocalTimeoutVote = (
  context: ApplyEntityInputContext,
  vote: EntityLeaderTimeoutVote,
  validators: readonly string[],
): void => {
  const { env, entityInput, entityOutbox, workingReplica } = context;
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  for (const validatorId of validators) {
    if (validatorId.toLowerCase() === workingReplica.signerId.toLowerCase()) {
      continue;
    }
    entityOutbox.push({
      entityId: entityInput.entityId,
      signerId: validatorId,
      leaderTimeoutVote: vote,
    });
  }
};

const signLocalTimeoutVote = async (
  context: ApplyEntityInputContext,
  incoming: EntityLeaderTimeoutVote,
  voteHash: string,
): Promise<EntityLeaderTimeoutVote | null> => {
  const { env, entityInput, workingReplica } = context;
  const voterId = incoming.voterId.toLowerCase();
  if (voterId !== workingReplica.signerId.toLowerCase() || incoming.signature || workingReplica.memberSync) {
    return null;
  }
  const vote = {
    ...incoming,
    signature: await signAccountFrame(env, workingReplica.signerId, voteHash),
  };
  // The scheduler emits a local unsigned intent. Persist the signed protocol
  // value so WAL replay never depends on process-local authorization markers.
  context.canonicalAppliedInput = {
    ...entityInput,
    leaderTimeoutVote: cloneIsolatedEntityLeaderTimeoutVote(vote),
  };
  return vote;
};

const applySelectedPreparedCertificateLock = (
  context: ApplyEntityInputContext,
  certificate: ReturnType<typeof buildEntityLeaderCertificate>,
  selected: SelectedPreparedEvidence,
): ApplyEntityInputResult | null => {
  const { workingReplica } = context;
  certificate.preparedFrameHash = selected.frame.hash;
  certificate.highQC = cloneEntityBftQC(selected.highQC);
  if (workingReplica.lockedQC && selected.highQC.view < workingReplica.lockedQC.view) {
    if (selected.frame.hash.toLowerCase() !== workingReplica.lockedQC.frameHash.toLowerCase()) {
      return rejectEntityConsensusInput(context, 'LEADER_CERTIFICATE_STALE_HIGH_QC');
    }
    const baseFrame =
      workingReplica.lockedFrame &&
      workingReplica.lockedFrame.height === selected.frame.height &&
      workingReplica.lockedFrame.hash.toLowerCase() === selected.frame.hash.toLowerCase()
        ? workingReplica.lockedFrame
        : selected.frame;
    workingReplica.lockedFrame = {
      ...baseFrame,
      leader: {
        ...baseFrame.leader,
        relayCertificate: cloneIsolatedEntityLeaderCertificate(certificate),
      },
    };
  } else if (!workingReplica.lockedQC || selected.highQC.view >= workingReplica.lockedQC.view) {
    workingReplica.lockedQC = cloneEntityBftQC(selected.highQC);
    workingReplica.lockedFrame = {
      ...selected.frame,
      leader: {
        ...selected.frame.leader,
        relayCertificate: cloneIsolatedEntityLeaderCertificate(certificate),
      },
    };
  }
  if (
    workingReplica.candidate &&
    (workingReplica.candidate.height !== selected.frame.height ||
      workingReplica.candidate.frameHash.toLowerCase() !== selected.frame.hash.toLowerCase())
  ) {
    delete workingReplica.candidate;
  }
  return null;
};

const installLeaderCertificate = (
  context: ApplyEntityInputContext,
  vote: EntityLeaderTimeoutVote,
  authorityState: ApplyEntityInputContext['workingReplica']['state'],
): ApplyEntityInputResult | null => {
  const { env, workingReplica } = context;
  const collectionKey = leaderVoteCollectionKey(vote);
  const votes = new Map([...workingReplica.leaderVotes ?? []]
    .filter(([, other]) => leaderVoteCollectionKey(other) === collectionKey));
  const power = calculateQuorumPower(authorityState.config, [...votes.keys()]);
  if (power < authorityState.config.threshold) return null;
  const existingCertificate = workingReplica.pendingLeaderCertificate;
  if (
    existingCertificate &&
    existingCertificate.targetHeight === vote.targetHeight &&
    existingCertificate.toView >= vote.toView &&
    (authorityState.config === workingReplica.state.config ||
      isLeaderCertificateValid(env, authorityState, existingCertificate))
  ) {
    return null;
  }
  const certificate = buildEntityLeaderCertificate(vote, votes);
  let selected: SelectedPreparedEvidence | null;
  try {
    selected = selectPreparedFrameFromCertificate(env, authorityState, certificate);
  } catch (error) {
    if (!(error instanceof FailureDispositionError && error.disposition === 'reject')) {
      throw error;
    }
    entityLog.error('leader.prepared_certificate_rejected', {
      error: error.message,
    });
    return rejectEntityConsensusInput(context, 'LEADER_PREPARED_CERTIFICATE_REJECTED');
  }
  if (selected) {
    const lockRejection = applySelectedPreparedCertificateLock(context, certificate, selected);
    if (lockRejection) return lockRejection;
  } else if (
    workingReplica.proposal &&
    workingReplica.proposal.height === vote.targetHeight &&
    effectiveProposalView(workingReplica.proposal) < vote.toView
  ) {
    // Phase-1 prepare votes carry no raw Hankos. When the timeout certificate
    // carries no PrepareQC, clear any speculative earlier-view proposal cleanly.
    delete workingReplica.proposal;
    if (
      !workingReplica.lockedFrame ||
      workingReplica.candidate?.frameHash.toLowerCase() !== workingReplica.lockedFrame.hash.toLowerCase()
    ) {
      delete workingReplica.candidate;
    }
  }
  if (
    workingReplica.proposal &&
    workingReplica.proposal.height === vote.targetHeight &&
    effectiveProposalView(workingReplica.proposal) < vote.toView
  ) {
    delete workingReplica.proposal;
  }
  if (workingReplica.bftRound && workingReplica.bftRound.height === vote.targetHeight && workingReplica.bftRound.view < vote.toView) {
    delete workingReplica.bftRound;
  }
  workingReplica.pendingLeaderCertificate = certificate;
  workingReplica.lastConsensusProgressAt = env.state.timestamp;
  entityLog.warn('leader.view_change_certified', {
    entity: shortId(workingReplica.entityId),
    from: shortId(vote.previousLeaderId),
    to: shortId(vote.nextLeaderId),
    view: vote.toView,
    power: power.toString(),
  });
  return null;
};

export const handleLeaderTimeoutVote = async (
  context: ApplyEntityInputContext,
): Promise<ApplyEntityInputResult | null> => {
  const { env, entityInput, workingReplica } = context;
  const incoming = entityInput.leaderTimeoutVote;
  if (!incoming) return null;
  const { replica: authorityReplica } = getNextAuthority(env, workingReplica);
  const authorityState = authorityReplica.state;
  try {
    assertEntityLeaderVoteMatchesState(authorityState, incoming, getReplicaProposalLeader(authorityReplica).view);
  } catch (error) {
    entityLog.warn('leader.vote.rejected', {
      error: error instanceof Error ? error.message : String(error),
    });
    return rejectEntityConsensusInput(context);
  }
  const voterId = incoming.voterId.toLowerCase();
  if (!authorityState.config.validators.some(validator => validator.toLowerCase() === voterId)) {
    return rejectEntityConsensusInput(context);
  }
  let voteHash: string;
  try {
    voteHash = hashEntityLeaderVoteBody(incoming);
  } catch (error) {
    if (error instanceof StorageFailureError || (error instanceof FailureDispositionError && error.disposition !== 'reject')) {
      throw error;
    }
    entityLog.warn('leader.vote.rejected', { error: error instanceof Error ? error.message : String(error) });
    return rejectEntityConsensusInput(context);
  }
  const vote = isLocalEntityLeaderTimeoutVote(incoming)
    ? await signLocalTimeoutVote(context, incoming, voteHash)
    : verifyAccountSignature(env, voterId, voteHash, incoming.signature)
      ? incoming
      : null;
  if (!vote) return rejectEntityConsensusInput(context);
  if (Boolean(vote.highQC) !== Boolean(vote.preparedFrame)) {
    return rejectEntityConsensusInput(context, 'LEADER_TIMEOUT_EVIDENCE_INCOMPLETE');
  }

  // One slot per voter, holding its highest view. A validator may sign any future
  // view, so a vote for view 10^8 must not displace or outrank the honest votes
  // for the next view: it only withholds that voter's own power.
  const votes = workingReplica.leaderVotes ??= new Map();
  const previousVote = votes.get(voterId);
  if (previousVote?.targetHeight === vote.targetHeight && vote.toView <= previousVote.toView) {
    let sameVote = false;
    if (vote.toView === previousVote.toView) {
      try {
        sameVote = canonicalConsensusValuesEqual(previousVote, vote);
      } catch (error) {
        if (error instanceof StorageFailureError || (error instanceof FailureDispositionError && error.disposition !== 'reject')) {
          throw error;
        }
        entityLog.warn('leader.vote_evidence_rejected', {
          voter: shortId(voterId),
          error: error instanceof Error ? error.message : String(error),
        });
        return rejectEntityConsensusInput(context, 'LEADER_TIMEOUT_EVIDENCE_INVALID');
      }
    }
    if (vote.toView < previousVote.toView || sameVote) return null;
    entityLog.error('leader.vote_equivocation', { voter: shortId(voterId) });
    return rejectEntityConsensusInput(context, 'ENTITY_LEADER_VOTE_EQUIVOCATION');
  }
  // Evidence is judged when its own signer submits it. Judged only at quorum, a
  // forged highQC would stay stored and reject the honest vote that completes it.
  try {
    selectPreparedFrameFromCertificate(
      env,
      authorityState,
      buildEntityLeaderCertificate(vote, new Map([[voterId, vote]])),
    );
  } catch (error) {
    if (!(error instanceof FailureDispositionError && error.disposition === 'reject')) {
      throw error;
    }
    entityLog.warn('leader.vote_evidence_rejected', {
      voter: shortId(voterId),
      error: error.message,
    });
    return rejectEntityConsensusInput(context, 'LEADER_TIMEOUT_EVIDENCE_INVALID');
  }
  votes.set(voterId, vote);
  if (voterId === workingReplica.signerId.toLowerCase()) {
    const prevFence = workingReplica.localLeaderTimeoutView;
    if (!prevFence || vote.targetHeight > prevFence.targetHeight) {
      workingReplica.localLeaderTimeoutView = { targetHeight: vote.targetHeight, toView: vote.toView };
    } else if (vote.targetHeight === prevFence.targetHeight && vote.toView > prevFence.toView) {
      workingReplica.localLeaderTimeoutView = { targetHeight: vote.targetHeight, toView: vote.toView };
    }
    broadcastLocalTimeoutVote(context, vote, authorityState.config.validators);
  }
  return installLeaderCertificate(context, vote, authorityState);
};
