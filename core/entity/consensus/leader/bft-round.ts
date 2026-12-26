import { signAccountFrame } from '../../../account/crypto';
import { LIMITS } from '../../../config/constants';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { shortHash, shortId } from '../../../support/logger';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import type {
  ConsensusConfig,
  EntityBftPhase,
  EntityBftQC,
  EntityBftRoundState,
  EntityBftVote,
  EntityCandidate,
  EntityFrame,
  EntityReplica,
} from '../../types';
import { finalizeCommitNotification } from '../commit/finalization';
import { getFrameAuthorityState, getNextAuthority } from '../authority/board-activation';
import { entityLog } from '../entity-log';
import { getPrevFrameHash } from '../frame/lineage';
import {
  commitEntityConsensusInput,
  deferEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { calculateQuorumPower, isSingleSignerBoard } from '../replica-validation';
import {
  buildEntityBftQC,
  buildEntityBftVoteBody,
  cloneEntityBftQC,
  cloneEntityBftVote,
  computeAuthorityBoardHash,
  signEntityBftVote,
  verifyEntityBftQC,
  verifyEntityBftVote,
} from './bft-votes';
import { getValidatorExecutionForFrame } from './certificates';

export const effectiveProposalView = (frame: EntityFrame): number =>
  frame.leader.relayCertificate?.preparedFrameHash === frame.hash
    ? frame.leader.relayCertificate.toView
    : frame.leader.view;

export const effectiveProposalPrepareSigner = (frame: EntityFrame): string =>
  normalizeEntityRef(
    frame.leader.relayCertificate?.preparedFrameHash === frame.hash
      ? frame.leader.relayCertificate.nextLeaderId
      : frame.leader.proposerSignerId,
  );

export const getLocalViewFence = (replica: EntityReplica, height: number): number => {
  const localValidatorId = normalizeEntityRef(replica.signerId);
  const timeoutFence =
    replica.localLeaderTimeoutView?.targetHeight === height
      ? replica.localLeaderTimeoutView.toView
      : -1;
  const certFence =
    replica.pendingLeaderCertificate?.targetHeight === height
      ? replica.pendingLeaderCertificate.toView
      : -1;
  let votedFence = -1;
  for (const vote of replica.leaderVotes?.values() ?? []) {
    if (
      normalizeEntityRef(vote.voterId) === localValidatorId &&
      vote.targetHeight === height &&
      vote.signature.length > 0 &&
      vote.toView > votedFence
    ) {
      votedFence = vote.toView;
    }
  }
  return Math.max(timeoutFence, certFence, votedFence);
};

export const recordLocalBftVote = (
  replica: EntityReplica,
  phase: EntityBftPhase,
  height: number,
  view: number,
  frameHash: string,
): boolean => {
  const hash = normalizeEntityRef(frameHash);
  if (!replica.bftVotedViews || replica.bftVotedViews.height !== height) {
    replica.bftVotedViews = { height, prepare: new Map(), commit: new Map() };
  }
  const map = phase === 'prepare' ? replica.bftVotedViews.prepare : replica.bftVotedViews.commit;
  const existing = map.get(view);
  if (existing !== undefined) return existing === hash;
  map.set(view, hash);
  return true;
};

const stripFrameForLockEvidence = (frame: EntityFrame): EntityFrame => {
  const clean = cloneIsolatedProposedEntityFrame(frame);
  delete clean.leader.relayCertificate;
  delete clean.collectedSigs;
  delete clean.hankos;
  delete clean.commitQC;
  return clean;
};

const broadcastBftMessage = (
  context: ApplyEntityInputContext,
  validators: readonly string[],
  bftMessage: NonNullable<ApplyEntityInputContext['entityInput']['bftMessage']>,
): void => {
  const local = normalizeEntityRef(context.workingReplica.signerId);
  for (const validatorId of validators) {
    if (normalizeEntityRef(validatorId) === local) continue;
    context.entityOutbox.push({
      entityId: context.entityInput.entityId,
      signerId: validatorId,
      bftMessage,
    });
  }
};

const publishPostDecisionPrecommits = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  localSignatures: readonly string[],
  validators: readonly string[],
): void => {
  const local = normalizeEntityRef(context.workingReplica.signerId);
  for (const validatorId of validators) {
    if (normalizeEntityRef(validatorId) === local) continue;
    context.entityOutbox.push({
      entityId: context.entityInput.entityId,
      signerId: validatorId,
      hashPrecommitFrame: { height: frame.height, frameHash: frame.hash },
      hashPrecommits: new Map([[context.workingReplica.signerId, [...localSignatures]]]),
    });
  }
};

export const computeSafeAuthorityBoardHash = (
  env: ApplyEntityInputContext['env'],
  config: ConsensusConfig,
): string | null => {
  try {
    return computeAuthorityBoardHash(env, config);
  } catch {
    return null;
  }
};

const isReplacedBoardPrepareAuthority = (
  env: ApplyEntityInputContext['env'],
  replica: EntityReplica,
  boardHash: string,
): boolean => {
  const nextAuthority = getNextAuthority(env, replica);
  if (nextAuthority.activationHeight === null) return false;
  const nextBoardHash = computeSafeAuthorityBoardHash(env, nextAuthority.replica.state.config);
  return !nextBoardHash || normalizeEntityRef(boardHash) !== nextBoardHash;
};

export const tryFinalizeMultiSignerCommit = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
): Promise<ApplyEntityInputResult | null> => {
  const { workingReplica } = context;
  const commitQC = workingReplica.commitQC;
  if (
    !commitQC ||
    commitQC.height !== frame.height ||
    commitQC.view < effectiveProposalView(frame) ||
    normalizeEntityRef(commitQC.frameHash) !== normalizeEntityRef(frame.hash)
  ) {
    return null;
  }
  const signers = [...(frame.collectedSigs?.keys() ?? [])];
  const power = calculateQuorumPower(execution.state.config, signers);
  if (power < execution.state.config.threshold) return null;
  const emitterId =
    frame.leader.relayCertificate?.preparedFrameHash === frame.hash
      ? frame.leader.relayCertificate.nextLeaderId
      : frame.leader.proposerSignerId;
  const isEmitter = normalizeEntityRef(emitterId) === normalizeEntityRef(workingReplica.signerId);
  if (!isEmitter && execution.jOutputs.length > 0) {
    entityLog.warn('commit.external_output_waiting_for_certified_emitter', {
      frame: shortHash(frame.hash),
      emitter: shortId(emitterId),
      jOutputs: execution.jOutputs.length,
    });
    return null;
  }
  frame.commitQC = cloneEntityBftQC(commitQC);
  return finalizeCommitNotification(
    context,
    frame,
    execution,
    frame.collectedSigs ?? new Map(),
    { broadcastCommit: true },
  );
};

const releasePostDecisionHankos = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  commitQC: EntityBftQC,
): Promise<ApplyEntityInputResult | null> => {
  const { env, workingReplica } = context;
  const round = workingReplica.bftRound;
  if (
    round &&
    round.height === frame.height &&
    normalizeEntityRef(round.frameHash) === normalizeEntityRef(frame.hash) &&
    round.hankoReleased
  ) {
    return tryFinalizeMultiSignerCommit(context, frame, execution);
  }
  const localSignatures = await Promise.all(
    execution.hashesToSign.map(hash => signAccountFrame(env, workingReplica.signerId, hash.hash)),
  );
  if (!frame.collectedSigs) frame.collectedSigs = new Map();
  frame.collectedSigs.set(normalizeEntityRef(workingReplica.signerId), localSignatures);
  if (round && round.height === frame.height && normalizeEntityRef(round.frameHash) === normalizeEntityRef(frame.hash)) {
    round.hankoReleased = true;
    round.commitQC = cloneEntityBftQC(commitQC);
  }
  frame.commitQC = cloneEntityBftQC(commitQC);
  if (workingReplica.proposal && normalizeEntityRef(workingReplica.proposal.hash) === normalizeEntityRef(frame.hash)) {
    workingReplica.proposal.collectedSigs = frame.collectedSigs;
    workingReplica.proposal.commitQC = cloneEntityBftQC(commitQC);
  }
  publishPostDecisionPrecommits(context, frame, localSignatures, execution.state.config.validators);
  entityLog.debug('bft.post_decision_hanko_released', {
    frame: shortHash(frame.hash),
    height: frame.height,
    view: commitQC.view,
    signatures: localSignatures.length,
  });
  return tryFinalizeMultiSignerCommit(context, frame, execution);
};

const bufferPendingPrepareQC = (replica: EntityReplica, prepareQC: EntityBftQC): void => {
  if (prepareQC.height <= replica.state.height) return;
  const current = replica.pendingPrepareQC;
  if (
    !current ||
    prepareQC.height > current.height ||
    (prepareQC.height === current.height && prepareQC.view >= current.view)
  ) {
    replica.pendingPrepareQC = cloneEntityBftQC(prepareQC);
  }
};

const installPrepareLock = (replica: EntityReplica, prepareQC: EntityBftQC, frame: EntityFrame): void => {
  if (frame.height !== prepareQC.height || normalizeEntityRef(frame.hash) !== normalizeEntityRef(prepareQC.frameHash)) {
    bufferPendingPrepareQC(replica, prepareQC);
    return;
  }
  const pending = replica.pendingPrepareQC;
  const matchingHigherPending =
    pending &&
    pending.height === frame.height &&
    normalizeEntityRef(pending.frameHash) === normalizeEntityRef(frame.hash) &&
    normalizeEntityRef(pending.boardHash) === normalizeEntityRef(prepareQC.boardHash) &&
    pending.view > prepareQC.view
      ? pending
      : undefined;
  const effectiveQC = matchingHigherPending ?? prepareQC;
  const current = replica.lockedQC;
  if (!current || effectiveQC.height > current.height || (effectiveQC.height === current.height && effectiveQC.view >= current.view)) {
    replica.lockedQC = cloneEntityBftQC(effectiveQC);
    replica.lockedFrame = stripFrameForLockEvidence(frame);
  }
  if (
    pending &&
    (pending.height < effectiveQC.height ||
      (pending.height === effectiveQC.height && pending.view <= effectiveQC.view))
  ) {
    delete replica.pendingPrepareQC;
  }
};

export const advanceBftRound = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  authorityConfig: ConsensusConfig,
  boardHash: string,
): Promise<ApplyEntityInputResult | null> => {
  const { env, workingReplica } = context;
  const round = workingReplica.bftRound;
  if (!round || round.height !== frame.height || normalizeEntityRef(round.frameHash) !== normalizeEntityRef(frame.hash)) {
    return null;
  }
  const replacedBoard = isReplacedBoardPrepareAuthority(env, workingReplica, boardHash);
  const hasConflictingCommitQC = Boolean(
    workingReplica.commitQC &&
    workingReplica.commitQC.height === frame.height &&
    normalizeEntityRef(workingReplica.commitQC.frameHash) !== normalizeEntityRef(frame.hash),
  );
  const validators = authorityConfig.validators;
  if (!replacedBoard && !hasConflictingCommitQC && !round.prepareQC && calculateQuorumPower(authorityConfig, [...round.prepareVotes.keys()]) >= authorityConfig.threshold) {
    const body = buildEntityBftVoteBody('prepare', workingReplica.state.entityId, boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash);
    const prepareQC = buildEntityBftQC(body, round.prepareVotes);
    round.prepareQC = prepareQC;
    installPrepareLock(workingReplica, prepareQC, frame);
    broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(prepareQC) });
    workingReplica.lastConsensusProgressAt = env.state.timestamp;
  }
  if (!replacedBoard && round.prepareQC && !round.commitQC && !hasConflictingCommitQC && getLocalViewFence(workingReplica, frame.height) <= round.view) {
    const localId = normalizeEntityRef(workingReplica.signerId);
    if (!round.commitVotes.has(localId) && recordLocalBftVote(workingReplica, 'commit', frame.height, round.view, frame.hash)) {
      const commitVote = await signEntityBftVote(
        env,
        workingReplica.signerId,
        buildEntityBftVoteBody('commit', workingReplica.state.entityId, boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash),
      );
      round.commitVotes.set(localId, commitVote.signature);
      broadcastBftMessage(context, validators, { kind: 'vote', vote: cloneEntityBftVote(commitVote) });
    }
  }
  if (!round.commitQC && calculateQuorumPower(authorityConfig, [...round.commitVotes.keys()]) >= authorityConfig.threshold) {
    if (hasConflictingCommitQC) {
      return rejectEntityConsensusInput(context, 'BFT_COMMIT_QC_CONFLICT');
    }
    const body = buildEntityBftVoteBody('commit', workingReplica.state.entityId, boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash);
    const commitQC = buildEntityBftQC(body, round.commitVotes);
    round.commitQC = commitQC;
    workingReplica.commitQC = cloneEntityBftQC(commitQC);
    broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(commitQC) });
    return releasePostDecisionHankos(context, frame, execution, commitQC);
  }
  if (round.commitQC) {
    return releasePostDecisionHankos(context, frame, execution, round.commitQC);
  }
  if (replacedBoard) {
    return noopEntityConsensusInput(context, 'BFT_QC_OTHER_BOARD_IGNORED');
  }
  return null;
};

const addVoteToRoundMap = (
  votes: Map<string, string>,
  voterId: string,
  signature: string,
): 'added' | 'duplicate' | 'equivocation' => {
  const key = normalizeEntityRef(voterId);
  const existing = votes.get(key);
  if (existing !== undefined) return existing === signature ? 'duplicate' : 'equivocation';
  votes.set(key, signature);
  return 'added';
};

export const initBftRoundForProposal = (
  env: ApplyEntityInputContext['env'],
  replica: EntityReplica,
  frame: EntityFrame,
  authorityConfig: ConsensusConfig,
  boardHash: string,
  initialVotes: readonly EntityBftVote[],
): void => {
  const buffered = replica.bftRound?.height === frame.height ? replica.bftRound.bufferedVotes ?? [] : [];
  const view = effectiveProposalView(frame);
  const round: EntityBftRoundState = {
    height: frame.height,
    view,
    boardHash: normalizeEntityRef(boardHash),
    parentFrameHash: frame.parentFrameHash,
    frameHash: normalizeEntityRef(frame.hash),
    prepareVotes: new Map(),
    commitVotes: new Map(),
  };
  for (const vote of initialVotes) {
    const target = vote.phase === 'prepare' ? round.prepareVotes : round.commitVotes;
    target.set(normalizeEntityRef(vote.voterId), vote.signature);
  }
  const remaining: EntityBftVote[] = [];
  for (const vote of buffered) {
    if (
      vote.view === round.view &&
      normalizeEntityRef(vote.frameHash) === round.frameHash &&
      vote.parentFrameHash === round.parentFrameHash &&
      verifyEntityBftVote(env, authorityConfig, boardHash, vote, round.parentFrameHash)
    ) {
      if (
        normalizeEntityRef(vote.voterId) === normalizeEntityRef(replica.signerId) &&
        !recordLocalBftVote(replica, vote.phase, vote.height, vote.view, vote.frameHash)
      ) {
        continue;
      }
      addVoteToRoundMap(vote.phase === 'prepare' ? round.prepareVotes : round.commitVotes, vote.voterId, vote.signature);
    } else if (vote.view > round.view) {
      remaining.push(vote);
    }
  }
  if (
    replica.lockedQC?.height === frame.height &&
    replica.lockedQC.view === round.view &&
    normalizeEntityRef(replica.lockedQC.frameHash) === round.frameHash &&
    normalizeEntityRef(replica.lockedQC.boardHash) === round.boardHash &&
    verifyEntityBftQC(env, authorityConfig, boardHash, replica.lockedQC, 'prepare')
  ) {
    round.prepareQC = cloneEntityBftQC(replica.lockedQC);
    installPrepareLock(replica, replica.lockedQC, frame);
  } else if (
    replica.pendingPrepareQC?.height === frame.height &&
    replica.pendingPrepareQC.view === round.view &&
    normalizeEntityRef(replica.pendingPrepareQC.frameHash) === round.frameHash &&
    normalizeEntityRef(replica.pendingPrepareQC.boardHash) === round.boardHash &&
    verifyEntityBftQC(env, authorityConfig, boardHash, replica.pendingPrepareQC, 'prepare')
  ) {
    const pendingPrepareQC = cloneEntityBftQC(replica.pendingPrepareQC);
    round.prepareQC = pendingPrepareQC;
    installPrepareLock(replica, pendingPrepareQC, frame);
    delete replica.pendingPrepareQC;
  }
  if (
    replica.commitQC?.height === frame.height &&
    replica.commitQC.view === round.view &&
    normalizeEntityRef(replica.commitQC.frameHash) === round.frameHash &&
    normalizeEntityRef(replica.commitQC.boardHash) === round.boardHash &&
    verifyEntityBftQC(env, authorityConfig, boardHash, replica.commitQC, 'commit')
  ) {
    round.commitQC = cloneEntityBftQC(replica.commitQC);
  }
  if (remaining.length > 0) round.bufferedVotes = remaining;
  replica.bftRound = round;
};

const bufferOutOfOrderVote = (
  context: ApplyEntityInputContext,
  vote: EntityBftVote,
): ApplyEntityInputResult => {
  const { env, workingReplica } = context;
  const currentBoardHash = computeSafeAuthorityBoardHash(env, workingReplica.state.config);
  if (!currentBoardHash) return rejectEntityConsensusInput(context, 'BFT_AUTHORITY_BOARD_INVALID');
  const voteBoardHash = normalizeEntityRef(vote.boardHash);
  const sameBoard = voteBoardHash === currentBoardHash;
  const next = getNextAuthority(env, workingReplica);
  const incomingBoard = sameBoard || next.activationHeight === null ? null : next.replica.state.config;
  const incomingBoardHash = incomingBoard ? computeAuthorityBoardHash(env, incomingBoard) : null;
  const matchesIncoming = incomingBoardHash === voteBoardHash;
  if (sameBoard && !verifyEntityBftVote(env, workingReplica.state.config, currentBoardHash, vote, getPrevFrameHash(workingReplica.state))) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  if (matchesIncoming && incomingBoard && !verifyEntityBftVote(env, incomingBoard, voteBoardHash, vote, getPrevFrameHash(workingReplica.state))) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  const parentFrameHash = getPrevFrameHash(workingReplica.state);
  const knownConfig = sameBoard ? workingReplica.state.config : matchesIncoming ? incomingBoard : null;
  // Another seat returns a vote of this very seat, which lost its replica: that vote still binds it.
  if (knownConfig && normalizeEntityRef(vote.voterId) === normalizeEntityRef(workingReplica.signerId) &&
    !recordLocalBftVote(workingReplica, vote.phase, vote.height, vote.view, vote.frameHash)) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_EQUIVOCATION');
  }
  const rawExisting = workingReplica.bftRound?.height === vote.height ? [...(workingReplica.bftRound.bufferedVotes ?? [])] : [];
  // Prune forged unverified entries for a now-known board before equivocation/capacity checks.
  const existing = knownConfig
    ? rawExisting.filter(
        item =>
          normalizeEntityRef(item.boardHash) !== voteBoardHash ||
          verifyEntityBftVote(env, knownConfig, voteBoardHash, item, parentFrameHash),
      )
    : rawExisting;
  const voter = normalizeEntityRef(vote.voterId);
  const conflict = knownConfig
    ? existing.find(
        item =>
          normalizeEntityRef(item.boardHash) === voteBoardHash &&
          item.phase === vote.phase &&
          item.view === vote.view &&
          normalizeEntityRef(item.voterId) === voter &&
          (normalizeEntityRef(item.frameHash) !== normalizeEntityRef(vote.frameHash) ||
            item.parentFrameHash !== vote.parentFrameHash ||
            item.signature !== vote.signature),
      )
    : undefined;
  if (conflict) return rejectEntityConsensusInput(context, 'BFT_BUFFERED_VOTE_EQUIVOCATION');
  const dup = existing.some(item =>
    normalizeEntityRef(item.boardHash) === voteBoardHash &&
    item.phase === vote.phase &&
    item.view === vote.view &&
    normalizeEntityRef(item.voterId) === voter &&
    normalizeEntityRef(item.frameHash) === normalizeEntityRef(vote.frameHash) &&
    item.parentFrameHash === vote.parentFrameHash &&
    item.signature === vote.signature,
  );
  const foreignCount = existing.filter(item => {
    const itemBoard = normalizeEntityRef(item.boardHash);
    return itemBoard !== currentBoardHash && itemBoard !== incomingBoardHash;
  }).length;
  const underCap = sameBoard || matchesIncoming
    ? existing.length - foreignCount < LIMITS.MAX_VALIDATORS * 2
    : foreignCount < LIMITS.MAX_VALIDATORS;
  let stored = false;
  if (!dup && underCap) {
    existing.push(cloneEntityBftVote(vote));
    stored = true;
    if (workingReplica.bftRound && workingReplica.bftRound.height === vote.height) {
      workingReplica.bftRound.bufferedVotes = existing;
    } else {
      workingReplica.bftRound = {
        height: vote.height,
        view: vote.view,
        boardHash: voteBoardHash,
        parentFrameHash: vote.parentFrameHash,
        frameHash: normalizeEntityRef(vote.frameHash),
        prepareVotes: new Map(),
        commitVotes: new Map(),
        bufferedVotes: existing,
      };
    }
  }
  return stored ? commitEntityConsensusInput(context) : noopEntityConsensusInput(context, 'BFT_VOTE_BUFFERED');
};

const handleIncomingBftVote = async (
  context: ApplyEntityInputContext,
  vote: EntityBftVote,
): Promise<ApplyEntityInputResult | null> => {
  const { env, workingReplica } = context;
  if (vote.parentFrameHash !== getPrevFrameHash(workingReplica.state)) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_PARENT_MISMATCH');
  }
  const proposal = workingReplica.proposal;
  const execution = proposal ? getValidatorExecutionForFrame(workingReplica, proposal) : undefined;
  const matchingProposal = Boolean(
    proposal &&
    execution &&
    proposal.height === vote.height &&
    effectiveProposalView(proposal) === vote.view &&
    normalizeEntityRef(proposal.hash) === normalizeEntityRef(vote.frameHash),
  );
  if (!matchingProposal || !proposal || !execution || !workingReplica.bftRound) {
    if (proposal && execution && vote.height === proposal.height) {
      const activeView = effectiveProposalView(proposal);
      if (vote.view < activeView) return noopEntityConsensusInput(context, 'BFT_VOTE_STALE_VIEW');
      if (vote.view === activeView && normalizeEntityRef(vote.frameHash) !== normalizeEntityRef(proposal.hash)) {
        return rejectEntityConsensusInput(context, 'BFT_VOTE_FRAME_MISMATCH');
      }
    }
    return bufferOutOfOrderVote(context, vote);
  }
  if (vote.parentFrameHash !== proposal.parentFrameHash) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_PARENT_MISMATCH');
  }
  const boardHash = workingReplica.bftRound.boardHash;
  if (!verifyEntityBftVote(env, execution.state.config, boardHash, vote, workingReplica.bftRound.parentFrameHash)) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  const voteMap = vote.phase === 'prepare' ? workingReplica.bftRound.prepareVotes : workingReplica.bftRound.commitVotes;
  const voterKey = normalizeEntityRef(vote.voterId);
  const existingSignature = voteMap.get(voterKey);
  if (existingSignature !== undefined && existingSignature !== vote.signature) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_EQUIVOCATION');
  }
  if (
    voterKey === normalizeEntityRef(workingReplica.signerId) &&
    !recordLocalBftVote(workingReplica, vote.phase, vote.height, vote.view, vote.frameHash)
  ) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_EQUIVOCATION');
  }
  if (existingSignature === undefined) voteMap.set(voterKey, vote.signature);
  return advanceBftRound(context, proposal, execution, execution.state.config, boardHash);
};

const handleIncomingBftQC = async (
  context: ApplyEntityInputContext,
  qc: EntityBftQC,
): Promise<ApplyEntityInputResult | null> => {
  const { env, workingReplica } = context;
  const proposal = workingReplica.proposal;
  const knownFrame = [proposal, workingReplica.lockedFrame].find(
    frame => frame !== undefined && frame.height === qc.height && normalizeEntityRef(frame.hash) === normalizeEntityRef(qc.frameHash),
  );
  const execution = proposal ? getValidatorExecutionForFrame(workingReplica, proposal) : undefined;
  const matchingProposalBody = knownFrame !== undefined;
  const matchingExecution = Boolean(
    proposal && execution && proposal.height === qc.height && normalizeEntityRef(proposal.hash) === normalizeEntityRef(qc.frameHash),
  );
  let baseConfig: ConsensusConfig = workingReplica.state.config;
  if (matchingExecution && execution) {
    baseConfig = execution.state.config;
  } else if (matchingProposalBody && knownFrame) {
    try {
      baseConfig = getFrameAuthorityState(env, workingReplica.state, knownFrame.txs).config;
    } catch {
      return rejectEntityConsensusInput(context, 'BFT_AUTHORITY_BOARD_INVALID');
    }
  }
  const baseBoardHash = computeSafeAuthorityBoardHash(env, baseConfig);
  if (!baseBoardHash) {
    return rejectEntityConsensusInput(context, 'BFT_AUTHORITY_BOARD_INVALID');
  }
  const qcBoardHash = normalizeEntityRef(qc.boardHash);
  if (qcBoardHash !== baseBoardHash) {
    // Never certify or install a lock under a board that no verified frame activates yet;
    // wait until the proposing frame containing BoardActivated is verified.
    return deferEntityConsensusInput(context, 'BFT_QC_BOARD_WAIT');
  }
  const targetConfig = baseConfig;
  const targetBoardHash = baseBoardHash;
  if (isSingleSignerBoard(targetConfig)) {
    return noopEntityConsensusInput(context, 'BFT_MESSAGE_SINGLE_SIGNER_IGNORED');
  }
  if (qc.parentFrameHash !== getPrevFrameHash(workingReplica.state)) {
    return rejectEntityConsensusInput(context, 'BFT_QC_PARENT_MISMATCH');
  }
  if (!verifyEntityBftQC(env, targetConfig, targetBoardHash, qc)) {
    return rejectEntityConsensusInput(context, 'BFT_QC_INVALID');
  }
  if (qc.phase === 'prepare') {
    // Once this seat's watcher has moved authority to an incoming board (without holding a
    // lock/commitQC on the replaced board), an uncommitted PrepareQC from the replaced board
    // must not be buffered into pendingPrepareQC or lock this seat out of the new board.
    // CommitQCs from the replaced board are still accepted below because they prove finality.
    if (isReplacedBoardPrepareAuthority(env, workingReplica, qcBoardHash)) {
      return noopEntityConsensusInput(context, 'BFT_QC_OTHER_BOARD_IGNORED');
    }
    if (
      workingReplica.commitQC &&
      workingReplica.commitQC.height === qc.height &&
      normalizeEntityRef(workingReplica.commitQC.frameHash) !== normalizeEntityRef(qc.frameHash)
    ) {
      return noopEntityConsensusInput(context, 'BFT_PREPARE_QC_SUPERSEDED_BY_COMMIT_QC');
    }
    if (matchingProposalBody && knownFrame) {
      installPrepareLock(workingReplica, qc, knownFrame);
      if (workingReplica.bftRound && workingReplica.bftRound.view === qc.view && matchingExecution && proposal && execution) {
        workingReplica.bftRound.prepareQC = cloneEntityBftQC(qc);
        return advanceBftRound(context, proposal, execution, targetConfig, targetBoardHash);
      }
      return commitEntityConsensusInput(context);
    }
    bufferPendingPrepareQC(workingReplica, qc);
    return commitEntityConsensusInput(context);
  }
  if (
    workingReplica.commitQC &&
    workingReplica.commitQC.height === qc.height &&
    normalizeEntityRef(workingReplica.commitQC.frameHash) !== normalizeEntityRef(qc.frameHash)
  ) {
    return rejectEntityConsensusInput(context, 'BFT_COMMIT_QC_CONFLICT');
  }
  const canAdvanceCommitQC =
    !workingReplica.commitQC || workingReplica.commitQC.height !== qc.height || qc.view >= workingReplica.commitQC.view;
  if (matchingExecution && proposal && execution) {
    const activeView = effectiveProposalView(proposal);
    if (qc.view < activeView) return noopEntityConsensusInput(context, 'BFT_QC_STALE_VIEW');
    if (canAdvanceCommitQC) workingReplica.commitQC = cloneEntityBftQC(qc);
    return releasePostDecisionHankos(context, proposal, execution, qc);
  }
  if (canAdvanceCommitQC) {
    workingReplica.commitQC = cloneEntityBftQC(qc);
    return commitEntityConsensusInput(context);
  }
  return noopEntityConsensusInput(context, 'BFT_QC_STALE_VIEW');
};

export const handleEntityBftMessage = async (
  context: ApplyEntityInputContext,
): Promise<ApplyEntityInputResult | null> => {
  const message = context.entityInput.bftMessage;
  if (!message || message.kind === 'sync' || message.kind === 'synced') return null;
  const { workingReplica } = context;
  const payload = message.kind === 'vote' ? message.vote : message.qc;
  if (normalizeEntityRef(payload.entityId) !== normalizeEntityRef(workingReplica.state.entityId)) {
    return rejectEntityConsensusInput(context, 'BFT_MESSAGE_ENTITY_MISMATCH');
  }
  if (payload.height <= workingReplica.state.height) {
    return message.kind === 'vote'
      ? noopEntityConsensusInput(context, 'BFT_VOTE_ALREADY_COMMITTED')
      : noopEntityConsensusInput(context, 'BFT_QC_ALREADY_COMMITTED');
  }
  if (payload.height > workingReplica.state.height + 1) {
    return deferEntityConsensusInput(context, 'BFT_MESSAGE_CATCH_UP_WAIT');
  }
  if (
    isSingleSignerBoard(workingReplica.state.config) &&
    normalizeEntityRef(payload.boardHash) === computeSafeAuthorityBoardHash(context.env, workingReplica.state.config)
  ) {
    return noopEntityConsensusInput(context, 'BFT_MESSAGE_SINGLE_SIGNER_IGNORED');
  }
  return message.kind === 'vote'
    ? handleIncomingBftVote(context, message.vote)
    : handleIncomingBftQC(context, message.qc);
};

/** Everything that these seats have signed in the open round, sent again to the named recipients. */
export const sendRoundProgress = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  round: EntityBftRoundState,
  signers: readonly string[],
  recipients: readonly string[],
): void => {
  const { entityId } = context.workingReplica.state;
  const sendVotes = (phase: EntityBftPhase, votes: ReadonlyMap<string, string>): void => {
    for (const signer of signers) {
      const voterId = normalizeEntityRef(signer);
      const signature = votes.get(voterId);
      if (!signature) continue;
      const body = buildEntityBftVoteBody(phase, entityId, round.boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash);
      broadcastBftMessage(context, recipients, { kind: 'vote', vote: { ...body, voterId, signature } });
    }
  };
  sendVotes('prepare', round.prepareVotes);
  if (round.prepareQC) broadcastBftMessage(context, recipients, { kind: 'qc', qc: cloneEntityBftQC(round.prepareQC) });
  sendVotes('commit', round.commitVotes);
  if (round.commitQC) broadcastBftMessage(context, recipients, { kind: 'qc', qc: cloneEntityBftQC(round.commitQC) });
  const localHankos = frame.collectedSigs?.get(normalizeEntityRef(context.workingReplica.signerId));
  if (round.hankoReleased && localHankos) {
    publishPostDecisionPrecommits(context, frame, localHankos, recipients);
  }
};

export const activeRoundFor = (replica: EntityReplica, frame: EntityFrame): EntityBftRoundState | null => {
  const round = replica.bftRound;
  return round?.height === frame.height && normalizeEntityRef(round.frameHash) === normalizeEntityRef(frame.hash)
    ? round
    : null;
};

export const reemitActiveBftProgress = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
): Promise<ApplyEntityInputResult | null> => {
  const round = activeRoundFor(context.workingReplica, frame);
  if (!round) return null;
  sendRoundProgress(context, frame, round, [context.workingReplica.signerId], execution.state.config.validators);
  const finalized = await tryFinalizeMultiSignerCommit(context, frame, execution);
  if (finalized) return finalized;
  return context.entityOutbox.length > 0
    ? commitEntityConsensusInput(context)
    : noopEntityConsensusInput(context, 'PROPOSAL_BFT_ALREADY_ACTIVE');
};
