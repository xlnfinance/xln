import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { initJBatch, batchAddExternalTokenToReserve, externalTokenToReserveIssue } from '../../../../jurisdiction/machine/batch';
import { isValidEntityId } from '../../../../protocol/identity';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';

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

  if (!/^0x[0-9a-fA-F]{40}$/.test(entityTx.data.contractAddress) || BigInt(contractAddress) === 0n) {
    const msg = `❌ Invalid external token contract: ${contractAddress}`;
    addMessage(newState, msg);
    throw new MalformedEntityFrameInputError('e2r', msg);
  }
  if (tokenType > 255 || externalTokenId < 0n || externalTokenId > UINT256_MAX) {
    throw new MalformedEntityFrameInputError('e2r', `E2R_TOKEN_INVALID:${tokenType}:${externalTokenId}`);
  }
  if (amount <= 0n || amount > UINT256_MAX) {
    const msg = `❌ External → Reserve amount must be a positive uint256`;
    addMessage(newState, msg);
    throw new MalformedEntityFrameInputError('e2r', msg);
  }
  const tokenIssue = externalTokenToReserveIssue(tokenType, amount);
  if (tokenIssue) throw new MalformedEntityFrameInputError('e2r', tokenIssue);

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
