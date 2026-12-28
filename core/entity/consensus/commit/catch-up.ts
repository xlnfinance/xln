import { shortHash } from '../../../support/logger';
import type { EntityFrame, EntityCandidate } from '../../types';
import { applyEntityFrame, getEntityFrameShapeError } from '../frame/application';
import {
  resolveReplayLeaderBaseState,
  verifyReplayedEntityFrame,
} from './replay-verify';
import {
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { getValidatorExecutionForFrame } from '../leader/certificates';
import { entityLog } from '../entity-log';
import { validateFrameJRange } from '../j-prefix/prefix-round';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { assertHtlcPreparedInfraContext } from '../../../books/pay/materialize-context';
import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import { assertEntityInfraContextAuthority } from '../frame/infra-context-validation';

export type CommitExecutionResolution =
  | { kind: 'execution'; execution: EntityCandidate }
  | { kind: 'result'; result: ApplyEntityInputResult };

const rejectInvalidCommitShape = (
  context: ApplyEntityInputContext,
  replayBaseState: Parameters<typeof getEntityFrameShapeError>[0],
  frame: EntityFrame,
): CommitExecutionResolution | null => {
  const shapeError = getEntityFrameShapeError(replayBaseState, frame.entityContext, frame.txs);
  if (!shapeError) return null;
  entityLog.warn('commit.frame_shape_rejected', { entity: shortHash(frame.hash), reason: shapeError });
  return { kind: 'result', result: rejectEntityConsensusInput(context, 'COMMIT_FRAME_INPUT_REJECTED') };
};

export const replayCommitFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  options: { readonly skipJRangeCheck?: boolean } = {},
): Promise<CommitExecutionResolution> => {
  const { env, workingReplica } = context;
  const { replayBaseState, frameLeader, activatedLeader } = resolveReplayLeaderBaseState(
    env,
    workingReplica.state,
    frame,
  );
  if (!options.skipJRangeCheck) {
    const jValidationResult = validateFrameJRange(context, frame, frameLeader.activeValidatorId, 'COMMIT');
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
    const shapeRejection = rejectInvalidCommitShape(context, replayBaseState, frame);
    if (shapeRejection) return shapeRejection;
    // Keep halt policy: untyped local bugs during certified commit replay must fail-stop,
    // never reject a quorum-signed frame and leave this seat free to fork the height.
    applied = await applyEntityFrame(
      env,
      replayBaseState,
      frame.entityContext,
      frame.txs,
      frame.timestamp,
      false,
      'halt',
      activatedLeader,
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
