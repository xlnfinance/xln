import { shortHash } from '../../../support/logger';
import type { EntityFrame, EntityCandidate } from '../../types';
import { applyEntityFrame } from '../frame/application';
import {
  resolveReplayLeaderBaseState,
  verifyReplayedEntityFrame,
} from './replay-verify';
import {
  deferEntityConsensusInput,
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { getValidatorExecutionForFrame } from '../leader/certificates';
import { entityLog } from '../entity-log';
import {
  getFrameJPrefixValidationError,
  getReplicaJRangeValidationError,
} from '../j-prefix/prefix-round';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';

export type CommitExecutionResolution =
  | { kind: 'execution'; execution: EntityCandidate }
  | { kind: 'result'; result: ApplyEntityInputResult };

const validateCatchUpJRange = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): ApplyEntityInputResult | null => {
  const { env, workingReplica } = context;
  const rangeError = getReplicaJRangeValidationError(
    env,
    workingReplica,
    frame.txs,
  );
  if (rangeError) {
    entityLog.error('commit.catch_up_j_range_rejected', { error: rangeError });
    return rejectEntityConsensusInput(context, 'COMMIT_J_RANGE_MISMATCH');
  }
  const prefixError = getFrameJPrefixValidationError(env, workingReplica, frame);
  if (!prefixError) return null;
  if (prefixError.code === 'J_PREFIX_LOCAL_HISTORY_BEHIND') {
    return deferEntityConsensusInput(context, 'COMMIT_J_PREFIX_HISTORY_WAIT');
  }
  if (prefixError.disposition !== 'retry') {
    entityLog.error('commit.j_prefix_rejected', {
      error: prefixError.message,
      frame: shortHash(frame.hash),
      frameHeight: frame.height,
      localHeight: workingReplica.state.height,
      certificateSigners: [...(frame.jPrefixCertificate?.attestations.keys() ?? [])],
      frameTxs: frame.txs.map(tx => tx.type),
    });
    return rejectEntityConsensusInput(context, 'COMMIT_J_RANGE_MISMATCH');
  }
  // Catch-up must apply H before reaching H+1, which finalizes the newer local
  // observation. Intrinsic range, root and signature checks remain mandatory.
  entityLog.info('commit.catch_up_local_j_prefix_ahead', {
    error: prefixError.message,
    frameHeight: frame.height,
    localFinalizedJHeight: workingReplica.state.lastFinalizedJHeight,
    localScannedThroughHeight:
      workingReplica.jHistory?.scannedThroughHeight ?? null,
  });
  return null;
};

export const replayCommitFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  options: { readonly skipJRangeCheck?: boolean } = {},
): Promise<CommitExecutionResolution> => {
  const { env, workingReplica } = context;
  if (!options.skipJRangeCheck) {
    const jValidationResult = validateCatchUpJRange(context, frame);
    if (jValidationResult) return { kind: 'result', result: jValidationResult };
  }
  const { replayBaseState, frameLeader } = resolveReplayLeaderBaseState(
    env,
    workingReplica.state,
    frame,
  );
  let applied: Awaited<ReturnType<typeof applyEntityFrame>>;
  try {
    applied = await applyEntityFrame(
      env,
      replayBaseState,
      frame.entityContext,
      frame.txs,
      frame.timestamp,
    );
  } catch (error) {
    if (!(error instanceof MalformedEntityFrameInputError)) throw error;
    entityLog.info('commit.execution_rejected', {
      txType: error.txType,
      rejection: error.rejection,
    });
    return {
      kind: 'result',
      result: rejectEntityConsensusInput(
        context,
        error.txType === 'entityCommand'
          ? 'COMMIT_ENTITY_COMMAND_REJECTED'
          : 'COMMIT_FRAME_INPUT_REJECTED',
      ),
    };
  }
  let verifiedOk = false;
  try {
    const verified = await verifyReplayedEntityFrame(context, frame, applied, frameLeader, {
      logEventPrefix: 'commit',
      eventsMismatchCode: 'COMMIT_FRAME_EVENTS_MISMATCH',
      stateRootMismatchCode: 'COMMIT_STATE_ROOT_MISMATCH',
      authorityRootMismatchCode: 'COMMIT_AUTHORITY_ROOT_MISMATCH',
    });
    if (!verified.accepted) return { kind: 'result', result: verified.result };
    verifiedOk = true;
    entityLog.warn('commit.catch_up_state_replayed', {
      height: frame.height,
      frame: shortHash(frame.hash),
    });
    return { kind: 'execution', execution: verified.execution };
  } finally {
    if (!verifiedOk) {
      await env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    }
  }
};

export const resolveCommitExecution = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): Promise<CommitExecutionResolution> => {
  const { workingReplica } = context;
  const existing = getValidatorExecutionForFrame(workingReplica, frame);
  if (existing) return { kind: 'execution', execution: existing };
  return replayCommitFrame(context, frame);
};
