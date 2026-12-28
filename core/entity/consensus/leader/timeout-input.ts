import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { signAccountFrame, verifyAccountSignature } from '../../../account/crypto';
import { shortId } from '../../../support/logger';
import {
  cloneIsolatedEntityLeaderCertificate,
  cloneIsolatedEntityLeaderTimeoutVote,
} from '../../state/input-clone';
import type { EntityFrame, EntityLeaderTimeoutVote } from '../../types';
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
import { cloneEntityBftQC, effectiveProposalView } from './bft-votes';
import { sendToOtherValidators } from './bft-round';
import { entityLog } from '../entity-log';
import { calculateQuorumPower } from '../replica-validation';
import { getNextAuthority, isLeaderCertificateValid } from '../authority/board-activation';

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
  const ofSelected = (frame: EntityFrame | undefined): EntityFrame | undefined =>
    frame?.height === selected.frame.height && frame.hash.toLowerCase() === selected.frame.hash.toLowerCase()
      ? frame
      : undefined;
  const installRelayed = (frame: EntityFrame): void => {
    workingReplica.lockedFrame = {
      ...frame,
      leader: { ...frame.leader, relayCertificate: cloneIsolatedEntityLeaderCertificate(certificate) },
    };
  };
  if (workingReplica.lockedQC && selected.highQC.view < workingReplica.lockedQC.view) {
    if (selected.frame.hash.toLowerCase() !== workingReplica.lockedQC.frameHash.toLowerCase()) {
      return rejectEntityConsensusInput(context, 'LEADER_CERTIFICATE_STALE_HIGH_QC');
    }
    installRelayed(ofSelected(workingReplica.lockedFrame) ?? selected.frame);
  } else {
    workingReplica.lockedQC = cloneEntityBftQC(selected.highQC);
    installRelayed(selected.frame);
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
  }
  if (
    workingReplica.proposal &&
    workingReplica.proposal.height === vote.targetHeight &&
    effectiveProposalView(workingReplica.proposal) < vote.toView
  ) {
    delete workingReplica.proposal;
    // Phase-1 prepare votes carry no raw Hankos. When the timeout certificate carries no PrepareQC, the state of
    // the speculative earlier-view proposal goes with it, unless it is the state of the locked frame.
    if (
      !selected &&
      workingReplica.candidate?.frameHash.toLowerCase() !== workingReplica.lockedFrame?.hash.toLowerCase()
    ) {
      delete workingReplica.candidate;
    }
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
    const fence = workingReplica.localLeaderTimeoutView;
    if (
      !fence ||
      vote.targetHeight > fence.targetHeight ||
      (vote.targetHeight === fence.targetHeight && vote.toView > fence.toView)
    ) {
      workingReplica.localLeaderTimeoutView = { targetHeight: vote.targetHeight, toView: vote.toView };
    }
    workingReplica.lastConsensusProgressAt = env.state.timestamp;
    sendToOtherValidators(context, authorityState.config.validators, () => ({ leaderTimeoutVote: vote }));
  }
  return installLeaderCertificate(context, vote, authorityState);
};
