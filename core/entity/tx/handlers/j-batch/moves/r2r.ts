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

import { addMessage } from '../../../../frame-events';
import { initJBatch, batchAddReserveToReserve, reserveToReserveIssue } from '../../../../../jurisdiction/machine/batch';
import { createStructuredLogger, shortId } from '../../../../../support/logger';
import { requireReserveForCandidate } from '../j-batch-reserve-admission';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';
import type { EntityTxHandler } from '../../../apply';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

export const handleR2R: EntityTxHandler<'r2r'> = (newState, { type, data }) => {
  const { toEntityId, tokenId, amount } = data;
  const issue = reserveToReserveIssue(toEntityId, tokenId, amount);
  if (issue) throw new MalformedEntityFrameInputError(type, issue);
  requireReserveForCandidate(newState, type, { type: 'reserveToReserve', receivingEntity: toEntityId, tokenId, amount });

  batchAddReserveToReserve(newState.jBatchState ??= initJBatch(), toEntityId, tokenId, amount);
  addMessage(newState,
    `📦 Queued R→R: ${amount} token ${tokenId} to ${toEntityId.slice(-4)} (use jBroadcast to commit)`
  );
  jBatchActionLog.debug('r2r.queued', {
    entity: shortId(newState.entityId),
    to: shortId(toEntityId),
    tokenId,
    amount: amount.toString(),
  });
  return { newState, outputs: [] };
};
