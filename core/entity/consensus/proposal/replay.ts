import { logError, shortHash } from '../../../support/logger';
import type { EntityFrame, EntityCandidate } from '../../types';
import { applyEntityFrame } from '../frame/application';
import {
  resolveReplayLeaderBaseState,
  verifyReplayedEntityFrame,
} from '../commit/replay-verify';
import { getEntityHashManifestMismatch } from '../input/hanko-witness';
import {
  rejectEntityConsensusInput,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from '../input/types';
import { entityLog } from '../entity-log';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';
import { assertHtlcPreparedInfraContext } from '../../../books/pay/materialize-context';
import { requireEntityEncryptionPrivateKey } from '../../auth/crypto';
import { assertEntityInfraContextAuthority } from '../frame/infra-context-validation';

export type ProposalReplayResult =
  | { accepted: true; execution: EntityCandidate }
  | { accepted: false; result: ApplyEntityInputResult };

const rejectProposal = (
  context: ApplyEntityInputContext,
  reason?: string,
): ProposalReplayResult => ({ accepted: false, result: rejectEntityConsensusInput(context, reason) });

const verifyManifestMismatch = (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
  hashesToSign: NonNullable<EntityCandidate['hashesToSign']>,
): ProposalReplayResult | null => {
  const mismatch = getEntityHashManifestMismatch(hashesToSign, frame.hashesToSign);
  if (!mismatch) return null;
  logError(
    'FRAME_CONSENSUS',
    `❌ BYZANTINE: Secondary hash manifest mismatch: ${mismatch}`,
    {
      frame: frame.hash,
      expected: hashesToSign,
      received: frame.hashesToSign ?? null,
    },
  );
  return rejectProposal(context);
};

export const replayProposedEntityFrame = async (
  context: ApplyEntityInputContext,
  frame: EntityFrame,
): Promise<ProposalReplayResult> => {
  const { replayBaseState, frameLeader, handoverFrameLeader } = resolveReplayLeaderBaseState(
    context.env,
    context.workingReplica.state,
    frame,
  );
  let applied: Awaited<ReturnType<typeof applyEntityFrame>>;
  try {
    await assertEntityInfraContextAuthority(
      context.env,
      frame.entityContext,
      context.workingReplica.state,
      frame.txs,
    );
    await assertHtlcPreparedInfraContext({
      state: { ...context.workingReplica.state, timestamp: frame.timestamp },
      proposalTxs: frame.txs,
      context: frame.entityContext,
      entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(
        context.env,
        context.workingReplica.state.entityId,
      ),
    });
    applied = await applyEntityFrame(
      context.env,
      replayBaseState,
      frame.entityContext,
      frame.txs,
      frame.timestamp,
      false,
      'reject',
      handoverFrameLeader,
    );
  } catch (error) {
    if (error instanceof MalformedEntityFrameInputError) {
      entityLog.info('proposal.execution_rejected', {
        txType: error.txType,
        rejection: error.rejection,
      });
      return rejectProposal(
        context,
        error.txType === 'entityCommand'
          ? 'PROPOSAL_ENTITY_COMMAND_REJECTED'
          : 'PROPOSAL_FRAME_INPUT_REJECTED',
      );
    }
    if (error instanceof FailureDispositionError && !(error instanceof StorageFailureError)) {
      entityLog.warn('proposal.execution_invariant_rejected', {
        code: error.code,
        disposition: error.disposition,
        error: error.message,
      });
      return rejectProposal(context, 'PROPOSAL_FRAME_INPUT_REJECTED');
    }
    throw error;
  }

  let verifiedOk = false;
  try {
    const verified = await verifyReplayedEntityFrame(context, frame, applied, frameLeader, {
      logEventPrefix: 'proposal',
      eventsMismatchCode: 'PROPOSAL_FRAME_EVENTS_MISMATCH',
      stateRootMismatchCode: 'PROPOSAL_STATE_ROOT_MISMATCH',
      authorityRootMismatchCode: 'PROPOSAL_AUTHORITY_ROOT_MISMATCH',
      frameHashMismatchCode: 'PROPOSAL_FRAME_HASH_MISMATCH',
      logRootDiagnostics: true,
    });
    if (!verified.accepted) return verified;
    const manifestFailure = verifyManifestMismatch(context, frame, verified.execution.hashesToSign ?? []);
    if (manifestFailure) return manifestFailure;
    verifiedOk = true;
    entityLog.debug('proposal.hash_verified', { frame: shortHash(frame.hash) });
    return { accepted: true, execution: verified.execution };
  } finally {
    if (!verifiedOk) {
      await context.env.accountAuthorityEntityStage?.discardFinishedAttempt?.();
    }
  }
};
