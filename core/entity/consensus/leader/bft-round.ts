import { signAccountFrame } from '../../../account/crypto';
import { LIMITS } from '../../../config/constants';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { shortHash, shortId } from '../../../support/logger';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import type {
  ConsensusConfig,
  EntityBftMessage,
  EntityBftPhase,
  EntityBftQC,
  EntityBftRoundState,
  EntityBftVote,
  EntityCandidate,
  EntityFrame,
  EntityOutput,
  EntityReplica,
} from '../../types';
import { finalizeCommitNotification } from '../commit/finalization';
import { getEntityFrameConsensusConfig, getPendingBoardHandoverConfig } from '../authority/board-handover';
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

const computeSafeAuthorityBoardHash = (
  env: ApplyEntityInputContext['env'],
  config: ConsensusConfig,
): string | null => {
  try {
    return computeAuthorityBoardHash(env, config);
  } catch {
    return null;
  }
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
  const validators = authorityConfig.validators;
  if (!round.prepareQC && calculateQuorumPower(authorityConfig, [...round.prepareVotes.keys()]) >= authorityConfig.threshold) {
    const body = buildEntityBftVoteBody('prepare', workingReplica.state.entityId, boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash);
    const prepareQC = buildEntityBftQC(body, round.prepareVotes);
    round.prepareQC = prepareQC;
    installPrepareLock(workingReplica, prepareQC, frame);
    broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(prepareQC) });
    workingReplica.lastConsensusProgressAt = env.state.timestamp;
  }
  if (round.prepareQC && !round.commitQC && getLocalViewFence(workingReplica, frame.height) <= round.view) {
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
  const pendingHandover = sameBoard ? null : resolvePendingHandoverConfig(workingReplica);
  const pendingBoardHash = pendingHandover ? computeSafeAuthorityBoardHash(env, pendingHandover) : null;
  if (pendingHandover && !pendingBoardHash) {
    return rejectEntityConsensusInput(context, 'BFT_PENDING_HANDOVER_BOARD_INVALID');
  }
  const matchesPending = Boolean(pendingBoardHash && pendingBoardHash === voteBoardHash);
  if (sameBoard && !verifyEntityBftVote(env, workingReplica.state.config, currentBoardHash, vote, getPrevFrameHash(workingReplica.state))) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  if (matchesPending && pendingHandover && !verifyEntityBftVote(env, pendingHandover, voteBoardHash, vote, getPrevFrameHash(workingReplica.state))) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  const parentFrameHash = getPrevFrameHash(workingReplica.state);
  const knownConfig = sameBoard ? workingReplica.state.config : matchesPending ? pendingHandover : null;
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
    return itemBoard !== currentBoardHash && itemBoard !== pendingBoardHash;
  }).length;
  const underCap = sameBoard || matchesPending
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
  const status = addVoteToRoundMap(voteMap, vote.voterId, vote.signature);
  if (status === 'equivocation') return rejectEntityConsensusInput(context, 'BFT_VOTE_EQUIVOCATION');
  return advanceBftRound(context, proposal, execution, execution.state.config, boardHash);
};

const resolvePendingHandoverConfig = (replica: EntityReplica): ConsensusConfig | null => {
  try {
    return getPendingBoardHandoverConfig(replica.state, replica.mempool);
  } catch {
    return null;
  }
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
      baseConfig = getEntityFrameConsensusConfig(env, workingReplica.state, knownFrame.txs);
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
    // Never certify or install a lock under an unverified mempool handover board;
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
    if (matchingProposalBody && knownFrame) {
      installPrepareLock(workingReplica, qc, knownFrame);
      if (workingReplica.bftRound && workingReplica.bftRound.view === qc.view && matchingExecution && proposal && execution) {
        workingReplica.bftRound.prepareQC = cloneEntityBftQC(qc);
        return advanceBftRound(context, proposal, execution, targetConfig, targetBoardHash);
      }
      return null;
    }
    bufferPendingPrepareQC(workingReplica, qc);
    return null;
  }
  const canAdvanceCommitQC =
    !workingReplica.commitQC || workingReplica.commitQC.height !== qc.height || qc.view >= workingReplica.commitQC.view;
  if (matchingExecution && proposal && execution) {
    const activeView = effectiveProposalView(proposal);
    if (qc.view < activeView) return noopEntityConsensusInput(context, 'BFT_QC_STALE_VIEW');
    if (canAdvanceCommitQC) workingReplica.commitQC = cloneEntityBftQC(qc);
    return releasePostDecisionHankos(context, proposal, execution, qc);
  }
  if (canAdvanceCommitQC) workingReplica.commitQC = cloneEntityBftQC(qc);
  return null;
};

export const handleEntityBftMessage = async (
  context: ApplyEntityInputContext,
): Promise<ApplyEntityInputResult | null> => {
  const message = context.entityInput.bftMessage;
  if (!message) return null;
  if (message.kind === 'sync') return syncBoardSeat(context, message);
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

/** Everything this seat has signed in the open round, sent again to the named seats. */
const sendRoundProgress = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  round: EntityBftRoundState,
  validators: readonly string[],
): void => {
  const { workingReplica } = context;
  const localId = normalizeEntityRef(workingReplica.signerId);
  const prepareSig = round.prepareVotes.get(localId);
  if (prepareSig) {
    broadcastBftMessage(context, validators, {
      kind: 'vote',
      vote: {
        ...buildEntityBftVoteBody('prepare', workingReplica.state.entityId, round.boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash),
        voterId: localId,
        signature: prepareSig,
      },
    });
  }
  if (round.prepareQC) broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(round.prepareQC) });
  const commitSig = round.commitVotes.get(localId);
  if (commitSig) {
    broadcastBftMessage(context, validators, {
      kind: 'vote',
      vote: {
        ...buildEntityBftVoteBody('commit', workingReplica.state.entityId, round.boardHash, frame.parentFrameHash, frame.height, round.view, frame.hash),
        voterId: localId,
        signature: commitSig,
      },
    });
  }
  if (round.commitQC) broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(round.commitQC) });
  const localHankos = frame.collectedSigs?.get(localId);
  if (round.hankoReleased && localHankos) {
    publishPostDecisionPrecommits(context, frame, localHankos, validators);
  }
};

const activeRoundFor = (replica: EntityReplica, frame: EntityFrame): EntityBftRoundState | null => {
  const round = replica.bftRound;
  return round?.height === frame.height && normalizeEntityRef(round.frameHash) === normalizeEntityRef(frame.hash)
    ? round
    : null;
};

/**
 * Devices of one board come and go, and a relay loses what it cannot deliver. When a seat
 * becomes reachable, each side sends what it still holds for the other: its last certified
 * frame, which the other may have missed by exactly one, and its own part of the open height.
 * Queued commands need nothing here: admission forwards them to the leader on every input.
 * Every message here was signed before and is checked again by its receiver.
 */
const syncBoardSeat = (
  context: ApplyEntityInputContext,
  { signerId, ask }: Extract<EntityBftMessage, { kind: 'sync' }>,
): ApplyEntityInputResult => {
  const { entityOutbox, workingReplica } = context;
  const { entityId, proposal, state } = workingReplica;
  const seat = normalizeEntityRef(signerId);
  const local = normalizeEntityRef(workingReplica.signerId);
  const handoverConfig = getPendingBoardHandoverConfig(state, workingReplica.mempool);
  const knownSeat = state.config.validators.some(validator => normalizeEntityRef(validator) === seat)
    || Boolean(handoverConfig?.validators.some(validator => normalizeEntityRef(validator) === seat));
  if (seat === local || !knownSeat) {
    return noopEntityConsensusInput(context, 'BOARD_SYNC_SEAT_UNKNOWN');
  }
  const send = (payload: Omit<EntityOutput, 'entityId' | 'signerId'>): void => {
    entityOutbox.push({ entityId, signerId, ...payload } as EntityOutput);
  };
  if (workingReplica.certifiedFrameHead) {
    send({ proposedFrame: cloneIsolatedProposedEntityFrame(workingReplica.certifiedFrameHead.frame) });
  }
  const attestation = workingReplica.jPrefixRound?.targetEntityHeight === state.height + 1
    ? workingReplica.jPrefixRound.attestations.get(local)
    : undefined;
  if (attestation) send({ jPrefixAttestations: new Map([[local, attestation]]) });
  const timeoutVote = workingReplica.leaderVotes?.get(local);
  if (timeoutVote?.targetHeight === state.height + 1) send({ leaderTimeoutVote: timeoutVote });
  if (proposal && effectiveProposalPrepareSigner(proposal) === local) {
    const opened = cloneIsolatedProposedEntityFrame(proposal);
    delete opened.hankos;
    delete opened.commitQC;
    opened.collectedSigs = new Map();
    send({ proposedFrame: opened });
  }
  const round = proposal ? activeRoundFor(workingReplica, proposal) : null;
  if (proposal && round) sendRoundProgress(context, proposal, round, [signerId]);
  if (ask) send({ bftMessage: { kind: 'sync', signerId: workingReplica.signerId } });
  return commitEntityConsensusInput(context);
};

export const reemitActiveBftProgress = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
): Promise<ApplyEntityInputResult | null> => {
  const round = activeRoundFor(context.workingReplica, frame);
  if (!round) return null;
  sendRoundProgress(context, frame, round, execution.state.config.validators);
  const finalized = await tryFinalizeMultiSignerCommit(context, frame, execution);
  if (finalized) return finalized;
  return context.entityOutbox.length > 0
    ? commitEntityConsensusInput(context)
    : noopEntityConsensusInput(context, 'PROPOSAL_BFT_ALREADY_ACTIVE');
};
