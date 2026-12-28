import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import { assertHtlcPreparedInfraContext } from '../../../books/pay/materialize-context';
import { FailureDispositionError, rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import { logError, shortHash } from '../../../support/logger';
import type { EntityRuntimeContext } from '../../runtime-context';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import type { EntityCandidate, EntityFrame, EntityState } from '../../types';
import { collectBoardHashes } from '../authority/account-envelopes';
import { getFrameAuthorityState, type FrameLeaderState } from '../authority/board-activation';
import { entityLog } from '../entity-log';
import { entityFrameEventsEqual, recomputeEntityFrameHash } from '../frame';
import { buildEntityHashesToSign, isEntityHashManifestRejected } from '../input/hanko-witness';
import { rejectEntityConsensusInput, type ApplyEntityInputContext, type ApplyEntityInputResult } from '../input/types';
import { getEntityLeaderState } from '../leader';
import { expectedCommittedLeaderState } from '../leader/certificates';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityAccountDigests,
  computeEntityAccountFieldDigests,
  computeEntityConsensusSectionDigestsCold,
  computeEntityFrameAuthorityRoot,
} from '../state-root';
import { applyEntityFrame, getEntityFrameShapeError, type EntityFrameResult } from './application';
import type { PlainTxErrorPolicy } from './application-types';
import { assertEntityInfraContextAuthority } from './infra-context-validation';
import { getPrevFrameHash } from './lineage';

/** The state that the frame's transactions run on: its leader is in charge unless the frame itself changes the board. */
export const withFrameLeaderState = (state: EntityState, leader: FrameLeaderState): EntityState => {
  const committed = getEntityLeaderState(state);
  return leader.view > committed.view || leader.activeValidatorId.toLowerCase() !== committed.activeValidatorId.toLowerCase()
    ? { ...state, leaderState: leader }
    : state;
};

export const resolveReplayLeaderBaseState = (
  env: EntityRuntimeContext,
  baseState: EntityState,
  frame: EntityFrame,
): {
  replayBaseState: EntityState;
  frameLeader: FrameLeaderState;
  /** First leader of the board which this frame puts in charge. */
  activatedLeader?: FrameLeaderState | undefined;
} => {
  const authorityBase = getFrameAuthorityState(env, baseState, frame.txs, frame.height);
  const frameLeader = expectedCommittedLeaderState(authorityBase, frame);
  return authorityBase === baseState
    ? { replayBaseState: withFrameLeaderState(baseState, frameLeader), frameLeader }
    : { replayBaseState: baseState, frameLeader, activatedLeader: frameLeader };
};

/** The state that a frame commits to, for its proposer and for everyone who replays it. */
export const buildFrameState = (
  { entityId }: EntityState,
  { height, timestamp }: Pick<EntityFrame, 'height' | 'timestamp'>,
  { newState }: EntityFrameResult,
  leaderState: FrameLeaderState,
): EntityState => ({ ...newState, entityId, height, timestamp, leaderState });

type ExecutedFrame = Readonly<{ applied: EntityFrameResult; frameLeader: FrameLeaderState }>;

/** Run the transactions of a frame that another seat built, on the committed state and with the context it carries. */
export const executeReceivedFrame = async (
  env: EntityRuntimeContext,
  baseState: EntityState,
  frame: EntityFrame,
  plainTxErrorPolicy: PlainTxErrorPolicy,
): Promise<ExecutedFrame> => {
  const { replayBaseState, frameLeader, activatedLeader } = resolveReplayLeaderBaseState(env, baseState, frame);
  await assertEntityInfraContextAuthority(env, frame.entityContext, baseState, frame.txs);
  await assertHtlcPreparedInfraContext({
    state: { ...baseState, timestamp: frame.timestamp },
    proposalTxs: frame.txs,
    context: frame.entityContext,
    entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(env, baseState.entityId),
  });
  // Refuse a malformed frame by type, before a plain error for it can halt this seat.
  const shapeError = getEntityFrameShapeError(replayBaseState, frame.entityContext, frame.txs);
  if (shapeError) throw rejectFailure('ENTITY_FRAME_SHAPE_INVALID', shapeError);
  const applied = await applyEntityFrame(
    env, replayBaseState, frame.entityContext, frame.txs, frame.timestamp, false, plainTxErrorPolicy, activatedLeader,
  );
  return { applied, frameLeader };
};

type FrameMismatch = Readonly<{
  part: 'EVENTS' | 'STATE_ROOT' | 'AUTHORITY_ROOT' | 'FRAME_HASH';
  state: EntityState;
  expected?: string;
  received?: string;
}>;

/** Compare every commitment of the frame with what its transactions gave here. */
export const verifyExecutedFrame = (
  baseState: EntityState,
  frame: EntityFrame,
  { applied, frameLeader }: ExecutedFrame,
): { candidate: EntityCandidate } | { mismatch: FrameMismatch } => {
  const { entityId } = baseState;
  const state = buildFrameState(baseState, frame, applied, frameLeader);
  if (!entityFrameEventsEqual(applied.events, frame.events)) return { mismatch: { part: 'EVENTS', state } };
  const stateRoot = computeCanonicalEntityConsensusStateHash(state);
  if (stateRoot !== frame.stateRoot) {
    return { mismatch: { part: 'STATE_ROOT', state, expected: stateRoot, received: frame.stateRoot } };
  }
  const authorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(state));
  if (authorityRoot !== frame.authorityRoot) {
    return { mismatch: { part: 'AUTHORITY_ROOT', state, expected: authorityRoot, received: frame.authorityRoot } };
  }
  const frameHash = recomputeEntityFrameHash(entityId, { ...frame, parentFrameHash: getPrevFrameHash(baseState) });
  if (frameHash !== frame.hash) {
    return { mismatch: { part: 'FRAME_HASH', state, expected: frameHash, received: frame.hash } };
  }
  return { candidate: buildEntityCandidate(applied, state, frameHash) };
};

export const buildEntityCandidate = (
  { outputs, jOutputs, candidateEffects, storageChanges, proposableAccounts, collectedHashes }: EntityFrameResult,
  state: EntityState,
  frameHash: string,
): EntityCandidate => ({
  frameHash,
  height: state.height,
  state,
  outputs,
  jOutputs,
  hashesToSign: buildEntityHashesToSign(
    state.entityId, state.height, frameHash, collectBoardHashes(state, frameHash, collectedHashes),
  ),
  candidateEffects,
  storageChanges,
  proposableAccounts: [...proposableAccounts],
});

type ReplayStage = 'PROPOSAL' | 'COMMIT';

/** Null when the failure is not the frame's fault and must reach the Runtime. */
const getExecutionRejection = (stage: ReplayStage, error: unknown): string | null => {
  if (error instanceof MalformedEntityFrameInputError) {
    const { txType, rejection } = error;
    entityLog.info(`${stage.toLowerCase()}.execution_rejected`, { txType, rejection });
    return txType === 'entityCommand' ? `${stage}_ENTITY_COMMAND_REJECTED` : `${stage}_FRAME_INPUT_REJECTED`;
  }
  // Retry, dispute and halt belong to the Runtime, for a proposal as for a certified frame.
  if (!(error instanceof FailureDispositionError) || error.disposition !== 'reject') return null;
  const { code, disposition, message } = error;
  entityLog.warn(`${stage.toLowerCase()}.execution_invariant_rejected`, { code, disposition, error: message });
  return `${stage}_FRAME_INPUT_REJECTED`;
};

const reportProposalMismatch = ({ part, state, expected, received }: FrameMismatch): void => {
  if (part === 'STATE_ROOT') {
    entityLog.error('proposal.state_root_rejected', {
      expected,
      received,
      sections: computeEntityConsensusSectionDigestsCold(state),
      accounts: computeEntityAccountDigests(state),
      accountFields: computeEntityAccountFieldDigests(state),
    });
  } else if (part === 'AUTHORITY_ROOT') {
    entityLog.error('proposal.authority_root_rejected', { expected, received });
  }
};

const REPLAY_MISMATCH_CODES: Record<ReplayStage, Partial<Record<FrameMismatch['part'], string>>> = {
  PROPOSAL: {
    EVENTS: 'PROPOSAL_FRAME_EVENTS_MISMATCH',
    STATE_ROOT: 'PROPOSAL_STATE_ROOT_MISMATCH',
    AUTHORITY_ROOT: 'PROPOSAL_AUTHORITY_ROOT_MISMATCH',
    FRAME_HASH: 'PROPOSAL_FRAME_HASH_MISMATCH',
  },
  COMMIT: {
    EVENTS: 'COMMIT_FRAME_EVENTS_MISMATCH',
    STATE_ROOT: 'COMMIT_STATE_ROOT_MISMATCH',
    AUTHORITY_ROOT: 'COMMIT_AUTHORITY_ROOT_MISMATCH',
  },
};

export type ReplayedFrame = { candidate: EntityCandidate } | { result: ApplyEntityInputResult };

/**
 * Replay a frame that another seat proposed or a quorum committed. A proposal downgrades every failure of
 * its own to a rejection; the certified frame of a commit halts on what no honest quorum could sign.
 */
export const replayReceivedFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  stage: ReplayStage,
): Promise<ReplayedFrame> => {
  const { env, workingReplica: { state: baseState } } = context;
  let executed: ExecutedFrame;
  try {
    executed = await executeReceivedFrame(env, baseState, frame, stage === 'COMMIT' ? 'halt' : 'reject');
  } catch (error) {
    const code = getExecutionRejection(stage, error);
    if (code === null) throw error;
    return { result: rejectEntityConsensusInput(context, code) };
  }
  let verified = false;
  try {
    const outcome = verifyExecutedFrame(baseState, frame, executed);
    if ('mismatch' in outcome) {
      const { mismatch } = outcome;
      if (stage === 'PROPOSAL') reportProposalMismatch(mismatch);
      if (mismatch.part === 'FRAME_HASH') {
        logError('FRAME_CONSENSUS', '❌ HASH MISMATCH: replayed frame hash rejected', {
          expected: mismatch.expected,
          received: mismatch.received,
        });
      }
      return { result: rejectEntityConsensusInput(context, REPLAY_MISMATCH_CODES[stage][mismatch.part]) };
    }
    if (stage === 'PROPOSAL' && isEntityHashManifestRejected(outcome.candidate.hashesToSign, frame, 'Secondary')) {
      return { result: rejectEntityConsensusInput(context) };
    }
    verified = true;
    if (stage === 'COMMIT') {
      entityLog.warn('commit.catch_up_state_replayed', { height: frame.height, frame: shortHash(frame.hash) });
    } else {
      entityLog.debug('proposal.hash_verified', { frame: shortHash(frame.hash) });
    }
    return outcome;
  } finally {
    if (!verified) await env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
  }
};
