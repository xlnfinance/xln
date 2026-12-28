import { initJBatch, batchAddExternalTokenToReserve, externalTokenToReserveIssue } from '../../../../../jurisdiction/machine/batch';
import { isValidEntityId } from '../../../../../protocol/identity';
import { addMessage } from '../../../../frame-events';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';
import type { EntityTxHandler } from '../../../apply';

export const handleE2R: EntityTxHandler<'e2r'> = (newState, { data }) => {
  const { amount, targetEntityId } = data;
  // State keeps one spelling of an address; its checksum case is presentation only.
  const contractAddress = data.contractAddress.toLowerCase();
  const recipientEntityId = targetEntityId ? targetEntityId.trim().toLowerCase() : newState.entityId;
  // The contract reads a zero recipient as the sender, so it is refused instead of meaning two things.
  if (targetEntityId !== undefined && (!isValidEntityId(recipientEntityId) || BigInt(recipientEntityId) === 0n)) {
    throw new MalformedEntityFrameInputError('e2r', `INVALID_ENTITY_ID:${targetEntityId}`);
  }
  const tokenType = typeof data.tokenType === 'number' ? data.tokenType : 0;
  const externalTokenId = typeof data.externalTokenId === 'bigint' ? data.externalTokenId : 0n;
  const internalTokenId = typeof data.internalTokenId === 'number' ? data.internalTokenId : 0;
  if (!/^0x[0-9a-fA-F]{40}$/.test(data.contractAddress) || BigInt(contractAddress) === 0n) {
    throw new MalformedEntityFrameInputError('e2r', `INVALID_CONTRACT:${data.contractAddress}`);
  }
  const tokenIssue = externalTokenToReserveIssue(tokenType, amount, externalTokenId);
  if (tokenIssue) throw new MalformedEntityFrameInputError('e2r', tokenIssue);
  batchAddExternalTokenToReserve(
    newState.jBatchState ??= initJBatch(),
    recipientEntityId,
    contractAddress,
    amount,
    tokenType,
    externalTokenId,
    internalTokenId,
  );

  addMessage(
    newState,
    `📦 Queued E→R: ${amount} via ${data.contractAddress.slice(0, 10)}... (use j_broadcast to commit)`,
  );

  return { newState, outputs: [] };
};
