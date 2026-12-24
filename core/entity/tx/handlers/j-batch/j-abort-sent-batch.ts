import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { JInput } from '../../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import {
  batchOpCount,
  cloneJBatch,
  supersedeSentBatch,
} from '../../../../jurisdiction/machine/batch';
import { openDisputeWork } from '../dispute/shared';
import { queueLocalJBatchBroadcast } from '../../j-events-batch';
import { releaseSubmittedDeposits } from '../../dispute-finalize-guards';

export async function handleJAbortSentBatch(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'j_abort_sent_batch' }>,
  env: EntityRuntimeContext,
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[]; jOutputs: JInput[] }> {
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const jOutputs: JInput[] = [];

  if (!newState.jBatchState?.sentBatch) {
    addMessage(newState, '⚠️ No sentBatch to abort');
    return { newState, outputs, jOutputs };
  }

  const sent = newState.jBatchState.sentBatch;
  const requeue = entityTx.data.requeueToCurrent !== false;
  const reason = entityTx.data.reason ? ` (${entityTx.data.reason})` : '';
  const sentSize = batchOpCount(sent.batch);
  const disputeWork = openDisputeWork(newState, sent.batch);
  const retained = requeue
    ? { ...cloneJBatch(sent.batch), disputeFinalizations: disputeWork.disputeFinalizations }
    : disputeWork;

  if (!requeue) releaseSubmittedDeposits(env, newState, sent.batch.reserveToCollateral);
  supersedeSentBatch(newState.jBatchState, retained);
  // Nobody else may be left to send what waits. A draft the operator still collects stays a draft.
  if (batchOpCount(retained) > 0 || newState.jBatchState.recoveryBatches || newState.jBatchState.autoBroadcastDraft) {
    queueLocalJBatchBroadcast(newState, outputs);
  }

  addMessage(
    newState,
    `🛑 Aborted sentBatch nonce=${sent.entityNonce} ops=${sentSize}` +
      (requeue ? ' (requeued to current)' : ' (dropped)') +
      reason,
  );

  return { newState, outputs, jOutputs };
}
