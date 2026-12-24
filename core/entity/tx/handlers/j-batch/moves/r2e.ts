/**
 * Reserve-to-external handler
 *
 * Entity withdraws reserve balance to an external EOA address encoded as bytes32.
 * The entity layer stays declarative: it only validates balance and appends the
 * operation into the next J-batch. J-broadcast remains the only on-chain commit path.
 */

import type { EntityInput, EntityState } from '../../../../types';
import type { EntityTx } from '../../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../../state-clone';
import { addMessage } from '../../../../frame-events';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';
import { batchAddReserveToExternal, initJBatch, reserveToExternalIssue } from '../../../../../jurisdiction/machine/batch';
import { describeReserveIssue, getReserveCandidateIssue } from '../j-batch-reserve-admission';

export async function handleR2E(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'r2e' }>,
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[] }> {
  const { receivingEntity, tokenId, amount } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const issue = reserveToExternalIssue(receivingEntity, tokenId, amount);
  if (issue) throw new MalformedEntityFrameInputError('r2e', issue);

  const reserveIssue = getReserveCandidateIssue(entityState, {
    type: 'reserveToExternalToken',
    receivingEntity,
    tokenId,
    amount,
  });
  if (reserveIssue) {
    const message = describeReserveIssue(reserveIssue);
    addMessage(newState, message);
    throw new MalformedEntityFrameInputError('r2e', message);
  }

  if (!newState.jBatchState) {
    newState.jBatchState = initJBatch();
  }

  batchAddReserveToExternal(newState.jBatchState, receivingEntity, tokenId, amount);
  addMessage(
    newState,
    `📦 Queued R→E: ${amount} token ${tokenId} to ${receivingEntity.slice(-8)} (use jBroadcast to commit)`,
  );

  return { newState, outputs };
}
