import { ethers } from 'ethers';

import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { initJBatch, batchAddExternalTokenToReserve } from '../../../../jurisdiction/machine/batch';
import { isValidEntityId } from '../../../../protocol/identity';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';

export async function handleE2R(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'e2r' }>,
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[] }> {
  const { contractAddress, amount, targetEntityId } = entityTx.data;
  const recipientEntityId = targetEntityId ? targetEntityId.trim().toLowerCase() : entityState.entityId;
  // The contract reads a zero recipient as the sender, so it is refused instead of meaning two things.
  if (targetEntityId !== undefined && (!isValidEntityId(recipientEntityId) || BigInt(recipientEntityId) === 0n)) {
    throw new MalformedEntityFrameInputError(
      'e2r',
      `INVALID_ENTITY_ID: e2r targetEntityId must be non-zero bytes32 hex, got "${String(targetEntityId)}"`,
    );
  }
  const tokenType = typeof entityTx.data.tokenType === 'number' ? entityTx.data.tokenType : 0;
  const externalTokenId = typeof entityTx.data.externalTokenId === 'bigint' ? entityTx.data.externalTokenId : 0n;
  const internalTokenId = typeof entityTx.data.internalTokenId === 'number' ? entityTx.data.internalTokenId : 0;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];

  if (!ethers.isAddress(contractAddress) || contractAddress === ethers.ZeroAddress) {
    const msg = `❌ Invalid external token contract: ${contractAddress}`;
    addMessage(newState, msg);
    throw new MalformedEntityFrameInputError('e2r', msg);
  }
  if (amount <= 0n) {
    const msg = `❌ External → Reserve amount must be positive`;
    addMessage(newState, msg);
    throw new MalformedEntityFrameInputError('e2r', msg);
  }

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
    `📦 Queued E→R: ${amount} via ${contractAddress.slice(0, 10)}... (use j_broadcast to commit)`,
  );

  return { newState, outputs };
}
