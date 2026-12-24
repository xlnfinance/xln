import type { EntityInput, EntityState } from '../../../../types';
import type { EntityTx } from '../../../../../types/entity-tx';
import { initJBatch, batchAddExternalTokenToReserve, externalTokenToReserveIssue } from '../../../../../jurisdiction/machine/batch';
import { isValidEntityId } from '../../../../../protocol/identity';
import { prepareEntityTxState } from '../../../../state-clone';
import { addMessage } from '../../../../frame-events';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';

export async function handleE2R(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'e2r' }>,
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[] }> {
  const { amount, targetEntityId } = entityTx.data;
  // State keeps one spelling of an address; its checksum case is presentation only.
  const contractAddress = entityTx.data.contractAddress.toLowerCase();
  const recipientEntityId = targetEntityId ? targetEntityId.trim().toLowerCase() : entityState.entityId;
  // The contract reads a zero recipient as the sender, so it is refused instead of meaning two things.
  if (targetEntityId !== undefined && (!isValidEntityId(recipientEntityId) || BigInt(recipientEntityId) === 0n)) {
    throw new MalformedEntityFrameInputError('e2r', `INVALID_ENTITY_ID:${targetEntityId}`);
  }
  const tokenType = typeof entityTx.data.tokenType === 'number' ? entityTx.data.tokenType : 0;
  const externalTokenId = typeof entityTx.data.externalTokenId === 'bigint' ? entityTx.data.externalTokenId : 0n;
  const internalTokenId = typeof entityTx.data.internalTokenId === 'number' ? entityTx.data.internalTokenId : 0;
  if (!/^0x[0-9a-fA-F]{40}$/.test(entityTx.data.contractAddress) || BigInt(contractAddress) === 0n) {
    throw new MalformedEntityFrameInputError('e2r', `INVALID_CONTRACT:${entityTx.data.contractAddress}`);
  }
  const tokenIssue = externalTokenToReserveIssue(tokenType, amount, externalTokenId);
  if (tokenIssue) throw new MalformedEntityFrameInputError('e2r', tokenIssue);

  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];

  if (!newState.jBatchState) {
    newState.jBatchState = initJBatch();
  }

  batchAddExternalTokenToReserve(
    newState.jBatchState,
    recipientEntityId,
    contractAddress,
    amount,
    tokenType,
    externalTokenId,
    internalTokenId,
  );

  addMessage(
    newState,
    `📦 Queued E→R: ${amount} via ${entityTx.data.contractAddress.slice(0, 10)}... (use j_broadcast to commit)`,
  );

  return { newState, outputs };
}
