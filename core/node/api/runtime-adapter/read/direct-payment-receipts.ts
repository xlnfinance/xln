import { isValidEntityId } from '../../../../protocol/identity';
import { unwrittenPaymentNote } from '../../../../protocol/payments/delivery';
import { isRecord, normalizeEntityRef } from '../../../../support/boundary-guards';
import type { FrameLogEntry } from '../../../../types/logging';

/** Only the peer's committed Account frame proves a credit. The gateway's first leg still owes a payment. */
export function directPaymentReceipts(log: FrameLogEntry): FrameLogEntry[] {
  if (log.message !== 'AccountFrameReceived' || !log.data) return [];
  const { accountTxs, accountFrameHash } = log.data;
  if (!Array.isArray(accountTxs) || typeof accountFrameHash !== 'string' || !accountFrameHash) return [];
  const entityId = normalizeEntityRef(log.data['entityId']);
  const fromEntity = normalizeEntityRef(log.data['counterpartyId']);
  if (!isValidEntityId(entityId) || !isValidEntityId(fromEntity) || entityId === fromEntity) return [];
  if (log.entityId && normalizeEntityRef(log.entityId) !== entityId) return [];

  return accountTxs.flatMap((tx: unknown, index): FrameLogEntry[] => {
    if (!isRecord(tx) || tx['type'] !== 'direct_payment' || !isRecord(tx['data'])) return [];
    const data = tx['data'];
    const { deliveryMode, route, tokenId, description } = data;
    if (deliveryMode !== 'direct' && deliveryMode !== 'trusted') return [];
    if (deliveryMode === 'trusted' && normalizeEntityRef(data['trustedGatewayEntityId']) !== fromEntity) return [];
    if (normalizeEntityRef(data['fromEntityId']) !== fromEntity || normalizeEntityRef(data['toEntityId']) !== entityId) return [];
    if (data['forwardAmount'] !== undefined || !Array.isArray(route) || route.length !== 1 || normalizeEntityRef(route[0]) !== entityId) return [];
    const amount = data['amount'];
    if ((typeof amount !== 'bigint' && typeof amount !== 'string') || !/^[1-9]\d*$/.test(amount.toString())) return [];
    if (typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId <= 0) return [];
    return [{
      ...log,
      entityId,
      message: 'DirectPaymentReceived',
      data: {
        entityId, fromEntity, toEntity: entityId, deliveryMode, tokenId, amount: amount.toString(),
        // The same frame may be committed by several directors. Equal amounts within it remain separate payments.
        paymentId: `${accountFrameHash.toLowerCase()}:${index}`,
        receivedAtMs: log.timestamp,
        ...(typeof description === 'string' && description !== unwrittenPaymentNote(entityId) ? { description } : {}),
      },
    }];
  });
}
