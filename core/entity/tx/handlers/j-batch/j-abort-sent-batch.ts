import type { EntityInput } from '../../../types';
import { addMessage } from '../../../frame-events';
import {
  batchOpCount,
  cloneJBatch,
  supersedeSentBatch,
} from '../../../../jurisdiction/machine/batch';
import { openDisputeWork } from '../dispute/shared';
import { queueLocalJBatchBroadcast } from '../../j-events-batch';
import { releaseSubmittedDeposits } from '../../dispute-finalize-guards';
import type { EntityTxHandler } from '../../apply';

export const handleJAbortSentBatch: EntityTxHandler<'j_abort_sent_batch'> = (newState, { data }, env) => {
  const outputs: EntityInput[] = [];
  const { jBatchState } = newState;
  const sent = jBatchState?.sentBatch;
  if (!sent) {
    addMessage(newState, '⚠️ No sentBatch to abort');
    return { newState, outputs };
  }

  const requeue = data.requeueToCurrent !== false;
  const sentSize = batchOpCount(sent.batch);
  const disputeWork = openDisputeWork(newState, sent.batch);
  const retained = requeue
    ? { ...cloneJBatch(sent.batch), disputeFinalizations: disputeWork.disputeFinalizations }
    : disputeWork;

  if (!requeue) releaseSubmittedDeposits(env, newState, sent.batch.reserveToCollateral);
  supersedeSentBatch(jBatchState, retained);
  // Nobody else may be left to send what waits. A draft the operator still collects stays a draft.
  if (batchOpCount(retained) > 0 || jBatchState.recoveryBatches || jBatchState.autoBroadcastDraft) {
    queueLocalJBatchBroadcast(newState, outputs);
  }

  addMessage(
    newState,
    `🛑 Aborted sentBatch nonce=${sent.entityNonce} ops=${sentSize}` +
      (requeue ? ' (requeued to current)' : ' (dropped)') +
      (data.reason ? ` (${data.reason})` : ''),
  );
  return { newState, outputs };
};
