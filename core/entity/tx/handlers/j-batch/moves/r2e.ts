/**
 * Reserve-to-external handler
 *
 * Entity withdraws reserve balance to an external EOA address encoded as bytes32.
 * The entity layer stays declarative: it only validates balance and appends the
 * operation into the next J-batch. J-broadcast remains the only on-chain commit path.
 */

import { addMessage } from '../../../../frame-events';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';
import { batchAddReserveToExternal, initJBatch, reserveToExternalIssue } from '../../../../../jurisdiction/machine/batch';
import { requireReserveForCandidate } from '../j-batch-reserve-admission';
import type { EntityTxHandler } from '../../../apply';

export const handleR2E: EntityTxHandler<'r2e'> = (newState, { type, data }) => {
  const { receivingEntity, tokenId, amount } = data;
  const issue = reserveToExternalIssue(receivingEntity, tokenId, amount);
  if (issue) throw new MalformedEntityFrameInputError(type, issue);
  requireReserveForCandidate(newState, type, { type: 'reserveToExternalToken', receivingEntity, tokenId, amount });

  batchAddReserveToExternal(newState.jBatchState ??= initJBatch(), receivingEntity, tokenId, amount);
  addMessage(
    newState,
    `📦 Queued R→E: ${amount} token ${tokenId} to ${receivingEntity.slice(-8)} (use jBroadcast to commit)`,
  );
  return { newState, outputs: [] };
};
