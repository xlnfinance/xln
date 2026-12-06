import { assertEntityConfigBoardAuthority } from '../../../hanko/signing';
import { shortHash, shortId } from '../../../support/logger';
import type { EntityFrame } from '../../types';
import {
  deferEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { replayProposedEntityFrame } from './replay';
import { expectedCommittedLeaderState } from '../leader/certificates';
import { entityLog } from '../entity-log';
import {
  getFrameJPrefixValidationError,
  getReplicaJRangeValidationError,
} from '../j-prefix/prefix-round';
import { preauthenticateEntityProposal } from './preauthentication';
import { isSingleSignerBoard } from '../replica-validation';
import {
  buildEntityBftVoteBody,
  cloneEntityBftVote,
  computeAuthorityBoardHash,
  signEntityBftVote,
} from '../leader/bft-votes';
import {
  advanceBftRound,
  effectiveProposalPrepareSigner,
  effectiveProposalView,
  initBftRoundForProposal,
  recordLocalBftVote,
  reemitActiveBftProgress,
} from '../leader/bft-round';

const validateProposalEnvelope = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): ApplyEntityInputResult | null => {
  const { workingReplica } = context;
  if (frame.height < workingReplica.state.height) {
    return noopEntityConsensusInput(context, 'PROPOSAL_STALE');
  }
  if (frame.height === workingReplica.state.height) {
    return workingReplica.state.prevFrameHash === frame.hash
      ? noopEntityConsensusInput(context, 'PROPOSAL_ALREADY_COMMITTED')
      : rejectEntityConsensusInput(context, 'PROPOSAL_HEIGHT_HASH_CONFLICT');
  }
  const existingFrame = workingReplica.proposal ?? workingReplica.lockedFrame;
  if (existingFrame) {
    if (existingFrame.hash === frame.hash) {
      if (effectiveProposalView(frame) <= effectiveProposalView(existingFrame)) {
        return null;
      }
      // Higher-view relay of our already-locked frame moves proposal view forward.
    } else if (existingFrame.height < frame.height) {
      return deferEntityConsensusInput(context, 'PROPOSAL_PRIOR_FRAME_PENDING');
    } else if (
      workingReplica.lockedQC &&
      workingReplica.lockedQC.height === frame.height &&
      frame.leader.certificate?.highQC &&
      frame.leader.certificate.highQC.view > workingReplica.lockedQC.view
    ) {
      // Authorized by a strictly higher PrepareQC from a valid timeout certificate.
    } else if (!workingReplica.lockedQC && !workingReplica.proposal) {
      // Un-QC'd speculative proposal already cleared.
    } else if (
      workingReplica.proposal &&
      !workingReplica.lockedQC &&
      effectiveProposalView(frame) > effectiveProposalView(workingReplica.proposal) &&
      frame.leader.certificate
    ) {
      // Certified higher view safely replaces un-locked previous-view proposal.
    } else {
      entityLog.error('proposal.conflict_rejected', {
        existing: shortHash(existingFrame.hash),
        incoming: shortHash(frame.hash),
      });
      return rejectEntityConsensusInput(context);
    }
  }
  if (
    workingReplica.commitQC &&
    workingReplica.commitQC.height === frame.height &&
    workingReplica.commitQC.frameHash.toLowerCase() !== frame.hash.toLowerCase()
  ) {
    return rejectEntityConsensusInput(context, 'PROPOSAL_CONFLICTS_WITH_COMMIT_QC');
  }
  const expectedPreviousHeight = frame.height - 1;
  if (workingReplica.state.height !== expectedPreviousHeight) {
    entityLog.warn('proposal.catch_up_wait', {
      signer: shortId(workingReplica.signerId),
      height: workingReplica.state.height,
      expectedPrevHeight: expectedPreviousHeight,
    });
    return deferEntityConsensusInput(context, 'PROPOSAL_CATCH_UP_STATE_WAIT');
  }
  return null;
};

const validateProposalViewAndJRange = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): ApplyEntityInputResult | null => {
  const { env, workingReplica } = context;
  const effectiveView = Math.max(
    frame.leader.view,
    frame.leader.certificate?.toView ?? -1,
    frame.leader.relayCertificate?.toView ?? -1,
  );
  const localValidatorId = workingReplica.signerId.trim().toLowerCase();
  const localFenceView =
    workingReplica.localLeaderTimeoutView?.targetHeight === frame.height
      ? workingReplica.localLeaderTimeoutView.toView
      : -1;
  const localVotedView = Math.max(
    localFenceView,
    ...[...(workingReplica.leaderVotes?.values() ?? [])]
      .filter(
        vote =>
          vote.voterId.trim().toLowerCase() === localValidatorId &&
          vote.targetHeight === frame.height &&
          vote.signature.length > 0,
      )
      .map(vote => vote.toView),
  );
  const certifiedView =
    workingReplica.pendingLeaderCertificate?.targetHeight === frame.height
      ? workingReplica.pendingLeaderCertificate.toView
      : -1;
  if (Math.max(localVotedView, certifiedView) > effectiveView) {
    // Transport reordering must not make a higher-view timeout signer later
    // authorize a superseded proposal.
    entityLog.info('proposal.superseded_by_local_view', {
      frame: shortHash(frame.hash),
      proposalView: effectiveView,
      localVotedView,
      certifiedView,
    });
    return rejectEntityConsensusInput(
      context,
      'PROPOSAL_SUPERSEDED_BY_LOCAL_VIEW_CHANGE',
    );
  }
  const lockedQC = workingReplica.lockedQC;
  if (lockedQC && lockedQC.height === frame.height && lockedQC.frameHash.toLowerCase() !== frame.hash.toLowerCase()) {
    const certHighQC = (frame.leader.relayCertificate ?? frame.leader.certificate)?.highQC;
    if (!certHighQC || certHighQC.view <= lockedQC.view || certHighQC.frameHash.toLowerCase() !== frame.hash.toLowerCase()) {
      return rejectEntityConsensusInput(context, 'PROPOSAL_CONFLICTS_WITH_LOCKED_QC');
    }
  }
  const expectedProposerId = expectedCommittedLeaderState(workingReplica.state, frame).activeValidatorId;
  const rangeError = getReplicaJRangeValidationError(
    env,
    workingReplica,
    frame.txs,
    expectedProposerId,
  );
  if (rangeError) {
    entityLog.error('proposal.j_range_rejected', { error: rangeError });
    return rejectEntityConsensusInput(context, 'PROPOSAL_J_RANGE_MISMATCH');
  }
  const prefixError = getFrameJPrefixValidationError(env, workingReplica, frame);
  if (!prefixError) return null;
  if (prefixError.code === 'J_PREFIX_LOCAL_HISTORY_BEHIND') {
    return deferEntityConsensusInput(context, 'PROPOSAL_J_PREFIX_HISTORY_WAIT');
  }
  if (prefixError.disposition === 'retry') {
    entityLog.info('proposal.j_prefix_stale', { error: prefixError.message });
  } else {
    entityLog.error('proposal.j_prefix_rejected', { error: prefixError.message });
  }
  return rejectEntityConsensusInput(context, 'PROPOSAL_J_RANGE_MISMATCH');
};

const broadcastPrepareVote = (
  context: ApplyEntityInputContext,
  vote: ReturnType<typeof cloneEntityBftVote>,
  validators: readonly string[],
): void => {
  const local = context.workingReplica.signerId.toLowerCase();
  for (const validatorId of validators) {
    if (validatorId.toLowerCase() === local) continue;
    context.entityOutbox.push({
      entityId: context.entityInput.entityId,
      signerId: validatorId,
      bftMessage: { kind: 'vote', vote: cloneEntityBftVote(vote) },
    });
  }
};

const respondToActiveDuplicate = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): Promise<ApplyEntityInputResult | null> => {
  const { workingReplica } = context;
  const active = workingReplica.proposal ?? workingReplica.lockedFrame;
  if (!active || active.hash !== frame.hash) return null;
  if (effectiveProposalView(frame) > effectiveProposalView(active)) return null;
  const candidate = workingReplica.candidate;
  if (!candidate || candidate.frameHash !== frame.hash) return null;
  return reemitActiveBftProgress(context, active, candidate);
};

const signAndPrepareProposal = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): Promise<ApplyEntityInputResult | null> => {
  const { env, workingReplica } = context;
  if ((frame.collectedSigs && frame.collectedSigs.size > 0) || frame.hankos?.length || frame.commitQC) {
    return rejectEntityConsensusInput(context, 'PROPOSAL_EARLY_HANKO_SIGNATURES_FORBIDDEN');
  }
  const replay = await replayProposedEntityFrame(context, frame);
  if (!replay.accepted) return replay.result;
  const { execution } = replay;
  let candidateInstalled = false;
  try {
    if (isSingleSignerBoard(execution.state.config)) {
      return rejectEntityConsensusInput(context, 'PROPOSAL_SINGLE_SIGNER_REQUIRES_COMMIT');
    }
    await assertEntityConfigBoardAuthority(
      env,
      workingReplica.state.entityId,
      execution.state.config,
      execution.state,
    );
    const localSigner = workingReplica.signerId.trim().toLowerCase();
    if (!execution.state.config.validators.some(v => v.trim().toLowerCase() === localSigner)) {
      return noopEntityConsensusInput(context, 'PROPOSAL_LOCAL_SIGNER_RETIRED');
    }
    const view = effectiveProposalView(frame);
    if (!recordLocalBftVote(workingReplica, 'prepare', frame.height, view, frame.hash)) {
      return rejectEntityConsensusInput(context, 'PROPOSAL_PREPARE_EQUIVOCATION');
    }
    const boardHash = computeAuthorityBoardHash(env, execution.state.config);
    const localVote = await signEntityBftVote(
      env,
      workingReplica.signerId,
      buildEntityBftVoteBody(
        'prepare',
        workingReplica.state.entityId,
        boardHash,
        frame.parentFrameHash,
        frame.height,
        view,
        frame.hash,
      ),
    );
    const prepareSignature = frame.leader.prepareSignature;
    if (!prepareSignature) {
      throw new Error(`PROPOSAL_PREPARE_SIGNATURE_MISSING:${frame.height}:${frame.hash}`);
    }
    const proposerVote = {
      ...buildEntityBftVoteBody(
        'prepare',
        workingReplica.state.entityId,
        boardHash,
        frame.parentFrameHash,
        frame.height,
        view,
        frame.hash,
      ),
      voterId: effectiveProposalPrepareSigner(frame),
      signature: prepareSignature,
    };
    workingReplica.proposal = {
      ...frame,
      hashesToSign: execution.hashesToSign,
      collectedSigs: new Map(),
    };
    workingReplica.candidate = execution;
    candidateInstalled = true;
    workingReplica.lastConsensusProgressAt = env.state.timestamp;
    initBftRoundForProposal(env, workingReplica, workingReplica.proposal, execution.state.config, boardHash, [
      proposerVote,
      cloneEntityBftVote(localVote),
    ]);
    broadcastPrepareVote(context, localVote, execution.state.config.validators);
    entityLog.debug('proposal.bft_prepare_sent', {
      recipients: Math.max(0, execution.state.config.validators.length - 1),
      frame: context.frameHash,
      view,
    });
    return advanceBftRound(context, workingReplica.proposal, execution, execution.state.config, boardHash);
  } finally {
    if (!candidateInstalled) {
      await env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    }
  }
};

export const handleProposedFramePrecommit = async (
  context: ApplyEntityInputContext,
): Promise<ApplyEntityInputResult | null> => {
  const frame = context.entityInput.proposedFrame;
  if (!frame) return null;
  const envelopeResult = validateProposalEnvelope(context, frame);
  if (envelopeResult) return envelopeResult;
  const authenticationResult = preauthenticateEntityProposal(context, frame);
  if (authenticationResult) return authenticationResult;
  const consensusResult = validateProposalViewAndJRange(context, frame);
  if (consensusResult) return consensusResult;
  const duplicateResult = await respondToActiveDuplicate(context, frame);
  if (duplicateResult) return duplicateResult;
  return signAndPrepareProposal(context, frame);
};
