import { signAccountFrame } from '../../../account/crypto';
import { LIMITS } from '../../../config/constants';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { shortHash, shortId } from '../../../support/logger';
import type {
  ConsensusConfig,
  EntityBftPhase,
  EntityBftQC,
  EntityBftRoundState,
  EntityBftVote,
  EntityCandidate,
  EntityFrame,
  EntityInput,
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
  buildFrameVoteBody,
  cloneEntityBftQC,
  cloneEntityBftVote,
  computeAuthorityBoardHash,
  effectiveProposalPrepareSigner,
  effectiveProposalView,
  signEntityBftVote,
  verifyEntityBftQC,
  verifyEntityBftVote,
} from './bft-votes';
import { getValidatorExecutionForFrame } from './certificates';
import { buildPreparedFrameEvidence } from './index';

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

/** Of a vote, a certificate or a round: the item itself when it stands for exactly this frame. */
const ofFrame = <T extends { height: number; frameHash: string }>(
  item: T | undefined,
  frame: Pick<EntityFrame, 'height' | 'hash'>,
): T | undefined =>
  item?.height === frame.height && normalizeEntityRef(item.frameHash) === normalizeEntityRef(frame.hash)
    ? item
    : undefined;

export const activeRoundFor = (replica: EntityReplica, frame: EntityFrame): EntityBftRoundState | undefined =>
  ofFrame(replica.bftRound, frame);

/** A quorum already decided another frame for this height. */
export const conflictsWithCommitQC = (
  { commitQC }: EntityReplica,
  frame: Pick<EntityFrame, 'height' | 'hash'>,
): boolean => commitQC?.height === frame.height && !ofFrame(commitQC, frame);

const votesOf = (round: EntityBftRoundState, phase: EntityBftPhase): Map<string, string> =>
  phase === 'prepare' ? round.prepareVotes : round.commitVotes;

/** False when this seat already voted for another frame in the same phase and view. */
const recordLocalBftVote = (
  replica: EntityReplica,
  { phase, height, view, frameHash }: Pick<EntityBftVote, 'phase' | 'height' | 'view' | 'frameHash'>,
): boolean => {
  const hash = normalizeEntityRef(frameHash);
  if (!replica.bftVotedViews || replica.bftVotedViews.height !== height) {
    replica.bftVotedViews = { height, prepare: new Map(), commit: new Map() };
  }
  const voted = replica.bftVotedViews[phase];
  const existing = voted.get(view);
  if (existing !== undefined) return existing === hash;
  voted.set(view, hash);
  return true;
};

/** This seat's own vote for the frame, or null when it already voted for another frame in that view. */
export const castLocalBftVote = async (
  { env, workingReplica }: ApplyEntityInputContext,
  phase: EntityBftPhase,
  frame: EntityFrame,
  boardHash: string,
  view: number,
): Promise<EntityBftVote | null> => {
  const body = buildFrameVoteBody(phase, workingReplica.state.entityId, boardHash, frame, view);
  return recordLocalBftVote(workingReplica, body)
    ? signEntityBftVote(env, workingReplica.signerId, body)
    : null;
};

/** The leader's prepare vote travels inside the frame that it proposes or relays, and opens the round. */
export const openLeaderBftRound = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  authorityConfig: ConsensusConfig,
  equivocationCode: string,
): Promise<string> => {
  const { env, workingReplica } = context;
  const boardHash = computeAuthorityBoardHash(env, authorityConfig);
  const view = effectiveProposalView(frame);
  const vote = await castLocalBftVote(context, 'prepare', frame, boardHash, view);
  if (!vote) throw new Error(`${equivocationCode}:${frame.height}:${view}`);
  frame.leader.prepareSignature = vote.signature;
  initBftRoundForProposal(env, workingReplica, frame, authorityConfig, boardHash, [vote]);
  return boardHash;
};

/** One output per other validator. Each gets its own payload, because a receiver may change it. */
export const sendToOtherValidators = (
  { entityInput: { entityId }, entityOutbox, workingReplica }: ApplyEntityInputContext,
  validators: readonly string[],
  payload: () => Omit<EntityInput, 'entityId' | 'signerId'>,
): void => {
  const local = normalizeEntityRef(workingReplica.signerId);
  for (const signerId of validators) {
    if (normalizeEntityRef(signerId) !== local) entityOutbox.push({ entityId, signerId, ...payload() });
  }
};

export const broadcastBftMessage = (
  context: ApplyEntityInputContext,
  validators: readonly string[],
  bftMessage: NonNullable<EntityInput['bftMessage']>,
): void => sendToOtherValidators(context, validators, () => ({ bftMessage }));

const publishPostDecisionPrecommits = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  localSignatures: readonly string[],
  validators: readonly string[],
): void => sendToOtherValidators(context, validators, () => ({
  hashPrecommitFrame: { height: frame.height, frameHash: frame.hash },
  hashPrecommits: new Map([[context.workingReplica.signerId, [...localSignatures]]]),
}));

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

/**
 * Commit once the collected Hanko signatures reach the threshold. A board with several seats also needs its
 * CommitQC: signatures alone do not name the height that they decide.
 */
export const tryFinalizeCommit = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
): Promise<ApplyEntityInputResult | null> => {
  const { workingReplica } = context;
  const { config } = execution.state;
  const commitQC = isSingleSignerBoard(config) ? undefined : ofFrame(workingReplica.commitQC, frame);
  if (!isSingleSignerBoard(config) && (!commitQC || commitQC.view < effectiveProposalView(frame))) return null;
  const signers = [...(frame.collectedSigs?.keys() ?? [])];
  if (calculateQuorumPower(config, signers) < config.threshold) return null;
  const emitterId = effectiveProposalPrepareSigner(frame);
  if (emitterId !== normalizeEntityRef(workingReplica.signerId) && execution.jOutputs.length > 0) {
    entityLog.warn('commit.external_output_waiting_for_certified_emitter', {
      frame: shortHash(frame.hash),
      emitter: shortId(emitterId),
      jOutputs: execution.jOutputs.length,
    });
    return null;
  }
  entityLog.debug('commit.threshold_reached', {
    signers: signers.length,
    hashes: execution.hashesToSign.length,
  });
  if (commitQC) frame.commitQC = cloneEntityBftQC(commitQC);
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
  const round = activeRoundFor(workingReplica, frame);
  if (round?.hankoReleased) return tryFinalizeCommit(context, frame, execution);
  const localSignatures = await Promise.all(
    execution.hashesToSign.map(hash => signAccountFrame(env, workingReplica.signerId, hash.hash)),
  );
  if (!frame.collectedSigs) frame.collectedSigs = new Map();
  frame.collectedSigs.set(normalizeEntityRef(workingReplica.signerId), localSignatures);
  if (round) {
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
  return tryFinalizeCommit(context, frame, execution);
};

/** The later certificate stands: a higher frame, or the same height in the same or a later view. */
const supersedes = (qc: EntityBftQC, current: EntityBftQC | undefined): boolean =>
  !current || qc.height > current.height || (qc.height === current.height && qc.view >= current.view);

const bufferPendingPrepareQC = (replica: EntityReplica, prepareQC: EntityBftQC): void => {
  if (prepareQC.height <= replica.state.height) return;
  if (supersedes(prepareQC, replica.pendingPrepareQC)) replica.pendingPrepareQC = cloneEntityBftQC(prepareQC);
};

/** The certificate must be for this frame: every caller has compared the two. */
const installPrepareLock = (replica: EntityReplica, prepareQC: EntityBftQC, frame: EntityFrame): void => {
  const pending = replica.pendingPrepareQC;
  const matchingPending = ofFrame(pending, frame);
  const effectiveQC =
    matchingPending &&
    normalizeEntityRef(matchingPending.boardHash) === normalizeEntityRef(prepareQC.boardHash) &&
    matchingPending.view > prepareQC.view
      ? matchingPending
      : prepareQC;
  if (supersedes(effectiveQC, replica.lockedQC)) {
    replica.lockedQC = cloneEntityBftQC(effectiveQC);
    replica.lockedFrame = buildPreparedFrameEvidence(frame);
  }
  if (supersedes(effectiveQC, pending)) delete replica.pendingPrepareQC;
};

export const advanceBftRound = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
  authorityConfig: ConsensusConfig,
  boardHash: string,
): Promise<ApplyEntityInputResult | null> => {
  const { env, workingReplica } = context;
  const round = activeRoundFor(workingReplica, frame);
  if (!round) return null;
  const { validators, threshold } = authorityConfig;
  const replacedBoard = isReplacedBoardPrepareAuthority(env, workingReplica, boardHash);
  const hasConflictingCommitQC = conflictsWithCommitQC(workingReplica, frame);
  const mayVote = !replacedBoard && !hasConflictingCommitQC;
  const hasQuorum = (phase: EntityBftPhase): boolean =>
    calculateQuorumPower(authorityConfig, [...votesOf(round, phase).keys()]) >= threshold;
  const certify = (phase: EntityBftPhase): EntityBftQC => buildEntityBftQC(
    buildFrameVoteBody(phase, workingReplica.state.entityId, boardHash, frame, round.view),
    votesOf(round, phase),
  );
  if (mayVote && !round.prepareQC && hasQuorum('prepare')) {
    const prepareQC = certify('prepare');
    round.prepareQC = prepareQC;
    installPrepareLock(workingReplica, prepareQC, frame);
    broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(prepareQC) });
    workingReplica.lastConsensusProgressAt = env.state.timestamp;
  }
  if (mayVote && round.prepareQC && !round.commitQC && getLocalViewFence(workingReplica, frame.height) <= round.view) {
    const localId = normalizeEntityRef(workingReplica.signerId);
    const vote = round.commitVotes.has(localId)
      ? null
      : await castLocalBftVote(context, 'commit', frame, boardHash, round.view);
    if (vote) {
      round.commitVotes.set(localId, vote.signature);
      broadcastBftMessage(context, validators, { kind: 'vote', vote });
    }
  }
  if (!round.commitQC && hasQuorum('commit')) {
    if (hasConflictingCommitQC) {
      return rejectEntityConsensusInput(context, 'BFT_COMMIT_QC_CONFLICT');
    }
    const commitQC = certify('commit');
    round.commitQC = commitQC;
    workingReplica.commitQC = cloneEntityBftQC(commitQC);
    broadcastBftMessage(context, validators, { kind: 'qc', qc: cloneEntityBftQC(commitQC) });
  }
  if (round.commitQC) return releasePostDecisionHankos(context, frame, execution, round.commitQC);
  return replacedBoard ? noopEntityConsensusInput(context, 'BFT_QC_OTHER_BOARD_IGNORED') : null;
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
  for (const { phase, voterId, signature } of initialVotes) {
    votesOf(round, phase).set(normalizeEntityRef(voterId), signature);
  }
  const remaining: EntityBftVote[] = [];
  for (const vote of buffered) {
    if (
      vote.view === round.view &&
      normalizeEntityRef(vote.frameHash) === round.frameHash &&
      vote.parentFrameHash === round.parentFrameHash &&
      verifyEntityBftVote(env, authorityConfig, boardHash, vote, round.parentFrameHash)
    ) {
      const voterId = normalizeEntityRef(vote.voterId);
      if (voterId === normalizeEntityRef(replica.signerId) && !recordLocalBftVote(replica, vote)) continue;
      const votes = votesOf(round, vote.phase);
      if (!votes.has(voterId)) votes.set(voterId, vote.signature);
    } else if (vote.view > round.view) {
      remaining.push(vote);
    }
  }
  const certifiedForRound = (qc: EntityBftQC | undefined, phase: EntityBftPhase): EntityBftQC | undefined => {
    const matching = ofFrame(qc, frame);
    return matching?.view === round.view &&
      normalizeEntityRef(matching.boardHash) === round.boardHash &&
      verifyEntityBftQC(env, authorityConfig, boardHash, matching, phase)
      ? cloneEntityBftQC(matching)
      : undefined;
  };
  const prepareQC = certifiedForRound(replica.lockedQC, 'prepare') ?? certifiedForRound(replica.pendingPrepareQC, 'prepare');
  if (prepareQC) {
    round.prepareQC = prepareQC;
    installPrepareLock(replica, prepareQC, frame);
  }
  const commitQC = certifiedForRound(replica.commitQC, 'commit');
  if (commitQC) round.commitQC = commitQC;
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
  const knownConfig = sameBoard ? workingReplica.state.config : incomingBoardHash === voteBoardHash ? incomingBoard : null;
  const parentFrameHash = getPrevFrameHash(workingReplica.state);
  if (knownConfig && !verifyEntityBftVote(env, knownConfig, voteBoardHash, vote, parentFrameHash)) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  // Another seat returns a vote of this very seat, which lost its replica: that vote still binds it.
  if (knownConfig && normalizeEntityRef(vote.voterId) === normalizeEntityRef(workingReplica.signerId) &&
    !recordLocalBftVote(workingReplica, vote)) {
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
  const sameSlot = existing.filter(item =>
    normalizeEntityRef(item.boardHash) === voteBoardHash &&
    item.phase === vote.phase &&
    item.view === vote.view &&
    normalizeEntityRef(item.voterId) === normalizeEntityRef(vote.voterId));
  const isSameVote = (item: EntityBftVote): boolean =>
    normalizeEntityRef(item.frameHash) === normalizeEntityRef(vote.frameHash) &&
    item.parentFrameHash === vote.parentFrameHash &&
    item.signature === vote.signature;
  if (knownConfig && !sameSlot.every(isSameVote)) {
    return rejectEntityConsensusInput(context, 'BFT_BUFFERED_VOTE_EQUIVOCATION');
  }
  const foreignCount = existing.filter(item => {
    const itemBoard = normalizeEntityRef(item.boardHash);
    return itemBoard !== currentBoardHash && itemBoard !== incomingBoardHash;
  }).length;
  const underCap = knownConfig
    ? existing.length - foreignCount < LIMITS.MAX_VALIDATORS * 2
    : foreignCount < LIMITS.MAX_VALIDATORS;
  if (sameSlot.some(isSameVote) || !underCap) return noopEntityConsensusInput(context, 'BFT_VOTE_BUFFERED');
  existing.push(cloneEntityBftVote(vote));
  if (workingReplica.bftRound?.height === vote.height) {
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
  return commitEntityConsensusInput(context);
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
  const round = workingReplica.bftRound;
  const activeView = proposal ? effectiveProposalView(proposal) : 0;
  if (!proposal || !execution || !round || activeView !== vote.view || !ofFrame(vote, proposal)) {
    if (proposal && execution && vote.height === proposal.height) {
      if (vote.view < activeView) return noopEntityConsensusInput(context, 'BFT_VOTE_STALE_VIEW');
      if (vote.view === activeView && !ofFrame(vote, proposal)) {
        return rejectEntityConsensusInput(context, 'BFT_VOTE_FRAME_MISMATCH');
      }
    }
    return bufferOutOfOrderVote(context, vote);
  }
  if (vote.parentFrameHash !== proposal.parentFrameHash) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_PARENT_MISMATCH');
  }
  const { boardHash } = round;
  if (!verifyEntityBftVote(env, execution.state.config, boardHash, vote, round.parentFrameHash)) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_SIGNATURE_INVALID');
  }
  const voteMap = votesOf(round, vote.phase);
  const voterKey = normalizeEntityRef(vote.voterId);
  const existingSignature = voteMap.get(voterKey);
  if (existingSignature !== undefined && existingSignature !== vote.signature) {
    return rejectEntityConsensusInput(context, 'BFT_VOTE_EQUIVOCATION');
  }
  if (
    voterKey === normalizeEntityRef(workingReplica.signerId) &&
    !recordLocalBftVote(workingReplica, vote)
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
  const target = { height: qc.height, hash: qc.frameHash };
  const isTarget = (frame: EntityFrame | undefined): frame is EntityFrame => frame !== undefined && Boolean(ofFrame(qc, frame));
  const knownFrame = [proposal, workingReplica.lockedFrame].find(isTarget);
  const execution = proposal ? getValidatorExecutionForFrame(workingReplica, proposal) : undefined;
  const active = isTarget(proposal) && execution ? { proposal, execution } : undefined;
  let config: ConsensusConfig = workingReplica.state.config;
  if (active) {
    config = active.execution.state.config;
  } else if (knownFrame) {
    try {
      config = getFrameAuthorityState(env, workingReplica.state, knownFrame.txs).config;
    } catch {
      return rejectEntityConsensusInput(context, 'BFT_AUTHORITY_BOARD_INVALID');
    }
  }
  const boardHash = computeSafeAuthorityBoardHash(env, config);
  if (!boardHash) {
    return rejectEntityConsensusInput(context, 'BFT_AUTHORITY_BOARD_INVALID');
  }
  const qcBoardHash = normalizeEntityRef(qc.boardHash);
  if (qcBoardHash !== boardHash) {
    // Never certify or install a lock under a board that no verified frame activates yet;
    // wait until the proposing frame containing BoardActivated is verified.
    return deferEntityConsensusInput(context, 'BFT_QC_BOARD_WAIT');
  }
  if (isSingleSignerBoard(config)) {
    return noopEntityConsensusInput(context, 'BFT_MESSAGE_SINGLE_SIGNER_IGNORED');
  }
  if (qc.parentFrameHash !== getPrevFrameHash(workingReplica.state)) {
    return rejectEntityConsensusInput(context, 'BFT_QC_PARENT_MISMATCH');
  }
  if (!verifyEntityBftQC(env, config, boardHash, qc)) {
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
    if (conflictsWithCommitQC(workingReplica, target)) {
      return noopEntityConsensusInput(context, 'BFT_PREPARE_QC_SUPERSEDED_BY_COMMIT_QC');
    }
    if (knownFrame) {
      installPrepareLock(workingReplica, qc, knownFrame);
      if (active && workingReplica.bftRound?.view === qc.view) {
        workingReplica.bftRound.prepareQC = cloneEntityBftQC(qc);
        return advanceBftRound(context, active.proposal, active.execution, config, boardHash);
      }
    } else {
      bufferPendingPrepareQC(workingReplica, qc);
    }
    return commitEntityConsensusInput(context);
  }
  if (conflictsWithCommitQC(workingReplica, target)) {
    return rejectEntityConsensusInput(context, 'BFT_COMMIT_QC_CONFLICT');
  }
  if (active && qc.view < effectiveProposalView(active.proposal)) {
    return noopEntityConsensusInput(context, 'BFT_QC_STALE_VIEW');
  }
  const { commitQC } = workingReplica;
  const isNewest = !commitQC || commitQC.height !== qc.height || qc.view >= commitQC.view;
  if (isNewest) workingReplica.commitQC = cloneEntityBftQC(qc);
  if (active) return releasePostDecisionHankos(context, active.proposal, active.execution, qc);
  return isNewest
    ? commitEntityConsensusInput(context)
    : noopEntityConsensusInput(context, 'BFT_QC_STALE_VIEW');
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
      const body = buildFrameVoteBody(phase, entityId, round.boardHash, frame, round.view);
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

export const reemitActiveBftProgress = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  execution: EntityCandidate,
): Promise<ApplyEntityInputResult | null> => {
  const round = activeRoundFor(context.workingReplica, frame);
  if (!round) return null;
  sendRoundProgress(context, frame, round, [context.workingReplica.signerId], execution.state.config.validators);
  const finalized = await tryFinalizeCommit(context, frame, execution);
  if (finalized) return finalized;
  return context.entityOutbox.length > 0
    ? commitEntityConsensusInput(context)
    : noopEntityConsensusInput(context, 'PROPOSAL_BFT_ALREADY_ACTIVE');
};
