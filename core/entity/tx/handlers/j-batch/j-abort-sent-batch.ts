import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { JInput } from '../../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import {
  batchAddRevealSecret,
  batchOpCount,
  cloneJBatch,
  createEmptyBatch,
  supersedeSentBatch,
  type JBatch,
} from '../../../../jurisdiction/machine/batch';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { openDisputeFinalizations } from '../dispute/shared';
import { queueLocalJBatchBroadcast } from '../../j-events-batch';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

const accountByCounterparty = (state: EntityState, counterparty: string) =>
  state.accounts.get(counterparty) ?? state.accounts.get(counterparty.toLowerCase());

const dropStaleCollateralToReserve = (state: EntityState, retained: JBatch): void => {
  const operations = retained.collateralToReserve;
  retained.collateralToReserve = operations.filter(operation => {
    const counterparty = String(operation.counterparty).toLowerCase();
    const account = accountByCounterparty(state, counterparty);
    const jNonce = account?.state.jNonce ?? 0;
    if (operation.nonce > jNonce) return true;
    jBatchActionLog.warn('abort.drop_stale_c2r', {
      entity: shortId(state.entityId),
      counterparty: shortId(counterparty),
      signedNonce: operation.nonce,
      jNonce,
    });
    // AccountSettled finality alone clears the workspace. This stale operation
    // may name an older workspace, so abort cannot delete the current one.
    return false;
  });
  if (retained.collateralToReserve.length !== operations.length) {
    jBatchActionLog.debug('abort.filtered_c2r', {
      entity: shortId(state.entityId),
      count: operations.length - retained.collateralToReserve.length,
    });
  }
};

const releaseR2CSubmittedLatches = (
  env: EntityRuntimeContext,
  state: EntityState,
  batch: JBatch,
): void => {
  for (const operation of batch.reserveToCollateral) {
    for (const pair of operation.pairs) {
      const accountId = String(pair.entity).toLowerCase();
      const account = getEntityAccountForWrite(state.accounts, accountId);
      if (!account) continue;
      applyEntityAccountEnvelopeUpdate(env, accountId, account, {
        type: 'setRebalanceSubmittedAt',
        tokenId: operation.tokenId,
      });
    }
  }
};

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
  const retained = requeue ? cloneJBatch(sent.batch) : createEmptyBatch();

  if (requeue) dropStaleCollateralToReserve(newState, retained);
  else releaseR2CSubmittedLatches(env, newState, sent.batch);
  retained.disputeFinalizations = openDisputeFinalizations(newState, sent.batch);
  const reveals = retained.revealSecrets.splice(0);
  supersedeSentBatch(newState.jBatchState, retained);
  // The withdrawn batch may keep reverting and its payments have a deadline, so their secrets go first, on their own.
  for (const { transformer, secret } of reveals) batchAddRevealSecret(newState.jBatchState, transformer, secret);
  // Nobody else may be left to send what waits. A draft the operator still collects stays a draft.
  if (newState.jBatchState.recoveryBatches || newState.jBatchState.autoBroadcastDraft || reveals.length > 0) {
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
