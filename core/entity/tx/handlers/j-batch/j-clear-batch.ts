/**
 * J-Clear-Batch Handler
 *
 * Manually clears the entity's pending jBatch.
 * Use when: batch rejected by J-machine, want to build fresh batch,
 * or abandoning pending operations. The steps of an open dispute stay.
 *
 * NOTE: This does NOT affect settlement workspaces - those must be
 * rejected/cleared separately if the settlement is no longer valid.
 */

import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { addMessage } from '../../../frame-events';
import { batchOpCount, hasJBatchWork } from '../../../../jurisdiction/machine/batch';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { requirePersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { openDisputeWork } from '../dispute/shared';
import type { EntityTxHandler } from '../../apply';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

export const handleJClearBatch: EntityTxHandler<'j_clear_batch'> = (newState, { data: { reason } }, env) => {
  const { jBatchState } = newState;
  // A signed batch can still execute on-chain. Clearing it would erase the
  // evidence/latches required to reconcile its nonce and financial effects.
  if (jBatchState?.sentBatch || (jBatchState?.recoveryBatches?.length ?? 0) > 0) {
    throw rejectFailure('J_CLEAR_BATCH_PENDING', 'Cannot clear a sent or recovery batch awaiting reconciliation');
  }
  if (!jBatchState) {
    addMessage(newState, `⚠️ No jBatchState to clear`);
    return { newState, outputs: [] };
  }

  const oldBatchSize = batchOpCount(jBatchState.batch);
  let resetSubmittedMarkers = 0;

  // Only the unsigned draft may be cleared.
  jBatchState.batch = openDisputeWork(newState, jBatchState.batch);
  jBatchState.status = hasJBatchWork(jBatchState) ? 'accumulating' : 'empty';

  // Manual recovery: release stale "submitted" latches so hub can retry requests.
  for (const accountId of newState.accounts.keys()) {
    const account = getEntityAccountForWrite(newState.accounts, accountId);
    if (!account) continue;
    // One typed release per token rather than one generic map write: the
    // Account stage must see exactly which markers this recovery dropped.
    const submittedTokenIds = [
      ...requirePersistentAccountStateMap(
        account.shadow.rebalance.submittedAtByToken,
        'rebalanceShadowSubmitted',
      ).keys(),
    ].sort((left, right) => left - right);
    resetSubmittedMarkers += submittedTokenIds.length;
    for (const tokenId of submittedTokenIds) {
      applyEntityAccountEnvelopeUpdate(env, accountId, account, {
        type: 'setRebalanceSubmittedAt',
        tokenId,
      });
    }
  }

  const reasonMsg = reason ? ` (${reason})` : '';
  const resetMsg = resetSubmittedMarkers > 0 ? `; reset ${resetSubmittedMarkers} submitted rebalance marker(s)` : '';
  jBatchActionLog.debug('clear.completed', {
    entity: shortId(newState.entityId),
    currentOps: oldBatchSize,
    resetSubmittedMarkers,
    reason: reason ?? '',
  });
  addMessage(newState, `🗑️ Cleared jBatch current=${oldBatchSize}${reasonMsg}${resetMsg}`);

  return { newState, outputs: [] };
};
