/**
 * Reserve-to-Reserve Handler
 *
 * Entity moves reserves to another entity (accumulates in jBatch for atomic broadcast)
 * Pattern: E-machine tx accumulates ops → jBroadcast tx commits batch → J-machine executes
 *
 * Flow:
 * 1. Entity validates sufficient reserve
 * 2. Add R→R operation to jBatch
 * 3. User reviews batch via UI
 * 4. jBroadcast tx commits batch to J-machine
 */

import type { EntityState, EntityInput } from '../../../../types';
import type { EntityTx } from '../../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../../state-clone';
import { addMessage } from '../../../../frame-events';
import { initJBatch, batchAddReserveToReserve, reserveToReserveIssue } from '../../../../../jurisdiction/machine/batch';
import { createStructuredLogger, shortId } from '../../../../../support/logger';
import { describeReserveIssue, getReserveCandidateIssue } from '../j-batch-reserve-admission';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

export async function handleR2R(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'r2r' }>,
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[] }> {
  const { toEntityId, tokenId, amount } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const issue = reserveToReserveIssue(toEntityId, tokenId, amount);
  if (issue) throw new MalformedEntityFrameInputError('r2r', issue);

  // Validate: Do we have enough reserve?
  const reserveIssue = getReserveCandidateIssue(entityState, {
    type: 'reserveToReserve',
    receivingEntity: toEntityId,
    tokenId,
    amount,
  });
  if (reserveIssue) {
    const msg = describeReserveIssue(reserveIssue);
    addMessage(newState, msg);
    jBatchActionLog.error('r2r.reserve_admission_failed', {
      entity: shortId(entityState.entityId),
      tokenId: reserveIssue.tokenId,
      operation: reserveIssue.opType,
      operationIndex: reserveIssue.opIndex,
      unresolvedDebtIndex: reserveIssue.unresolvedDebtIndex,
      currentReserve: reserveIssue.availableAfterDebt.toString(),
      amount: reserveIssue.requiredAmount.toString(),
    });
    throw new MalformedEntityFrameInputError('r2r', msg);
  }

  // Initialize jBatch on first use
  if (!newState.jBatchState) {
    newState.jBatchState = initJBatch();
  }

  // Add to jBatch (will be broadcast via j_broadcast tx)
  batchAddReserveToReserve(
    newState.jBatchState,
    toEntityId,
    tokenId,
    amount
  );

  addMessage(newState,
    `📦 Queued R→R: ${amount} token ${tokenId} to ${toEntityId.slice(-4)} (use jBroadcast to commit)`
  );

  jBatchActionLog.debug('r2r.queued', {
    entity: shortId(entityState.entityId),
    to: shortId(toEntityId),
    tokenId,
    amount: amount.toString(),
  });

  return { newState, outputs };
}
