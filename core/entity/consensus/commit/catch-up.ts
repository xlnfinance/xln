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
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { assertHtlcPreparedInfraContext } from '../../../books/pay/materialize-context';
import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import { assertEntityInfraContextAuthority } from '../frame/infra-context-validation';

export type CommitExecutionResolution =
  | { kind: 'execution'; execution: EntityCandidate }
  | { kind: 'result'; result: ApplyEntityInputResult };

const validateCatchUpJRange = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  expectedProposerId: string,
): ApplyEntityInputResult | null => {
  const { env, workingReplica } = context;
  const rangeError = getReplicaJRangeValidationError(
    env,
    workingReplica,
    frame.txs,
    expectedProposerId,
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
  const { replayBaseState, frameLeader } = resolveReplayLeaderBaseState(
    env,
    workingReplica.state,
    frame,
  );
  if (!options.skipJRangeCheck) {
    const jValidationResult = validateCatchUpJRange(context, frame, frameLeader.activeValidatorId);
    if (jValidationResult) return { kind: 'result', result: jValidationResult };
  }
  let applied: Awaited<ReturnType<typeof applyEntityFrame>>;
  try {
    await assertEntityInfraContextAuthority(
      env,
      frame.entityContext,
      workingReplica.state,
      frame.txs,
    );
    await assertHtlcPreparedInfraContext({
      state: { ...workingReplica.state, timestamp: frame.timestamp },
      proposalTxs: frame.txs,
      context: frame.entityContext,
      entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(
        env,
        workingReplica.state.entityId,
      ),
    });
    applied = await applyEntityFrame(
      env,
      replayBaseState,
      frame.entityContext,
      frame.txs,
      frame.timestamp,
    );
  } catch (error) {
    if (error instanceof MalformedEntityFrameInputError) {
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
    // A certified replay must propagate retry, dispute and halt to the runtime.
    if (error instanceof FailureDispositionError && error.disposition === 'reject') {
      entityLog.warn('commit.execution_invariant_rejected', {
        code: error.code,
        disposition: error.disposition,
        error: error.message,
      });
      return {
        kind: 'result',
        result: rejectEntityConsensusInput(context, 'COMMIT_FRAME_INPUT_REJECTED'),
      };
    }
    throw error;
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
