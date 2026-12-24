import type { AccountFailedDirectPayment, AccountRefusedTransaction } from '../../../account/consensus/types';
import type { AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityCandidateEffect } from '../../types';

type RuntimeEvent = Extract<EntityCandidateEffect, { kind: 'runtimeEvent' }>;

/** The fields by which a wallet finds the refused command on its screens. */
const COMMAND_FIELDS = [
  'offerId',
  'targetEntityId',
  'counterpartyEntityId',
  'tokenId',
  'amount',
  'giveTokenId',
  'giveAmount',
  'wantTokenId',
  'wantAmount',
] as const;

/** The transactions a person confirmed together; they are refused together. */
const confirmedTxs = (tx: EntityTx | AccountTx): readonly (EntityTx | AccountTx)[] => {
  if (tx.type === 'entityCommand') return tx.data.txs.flatMap(confirmedTxs);
  if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') {
    return tx.data.action.data.txs.flatMap(confirmedTxs);
  }
  return [tx];
};

/**
 * A command that leaves its queue without a frame leaves no trace in State, so this event is its only record.
 * The admission drops stale signed commands without it: one may be a late copy of a command that was carried
 * out, and a false refusal would invite the person to pay twice.
 */
export const commandRefusedEvents = (
  entityId: string,
  tx: EntityTx | AccountTx,
  reason: string,
  counterpartyId?: string,
): RuntimeEvent[] =>
  confirmedTxs(tx).map(refused => {
    const fields: Record<string, unknown> = { ...refused.data };
    const route = fields['route'];
    // A swap between networks carries its order inside the route.
    const orderId = route && typeof route === 'object' && 'orderId' in route ? route.orderId : fields['orderId'];
    return {
      kind: 'runtimeEvent',
      eventName: 'CommandRefused',
      data: {
        entityId,
        txType: refused.type,
        reason,
        ...(counterpartyId ? { counterpartyId } : {}),
        ...(orderId !== undefined ? { orderId } : {}),
        ...Object.fromEntries(
          COMMAND_FIELDS.filter(field => fields[field] !== undefined).map(field => [field, fields[field]]),
        ),
      },
    };
  });

/** Own Account transactions that the own check or the other side refused for good. */
export const refusedAccountIntentEvents = (
  entityId: string,
  counterpartyId: string,
  refused: {
    failedDirectPayments?: readonly AccountFailedDirectPayment[];
    refusedTransactions?: readonly AccountRefusedTransaction[];
  },
): RuntimeEvent[] => [
  ...(refused.failedDirectPayments ?? []).map(({ data, reason }): RuntimeEvent => ({
    kind: 'runtimeEvent',
    eventName: 'PaymentFailed',
    data: {
      entityId,
      targetEntityId: data.route?.at(-1) ?? data.toEntityId,
      tokenId: data.tokenId,
      amount: data.forwardAmount ?? data.amount,
      reason,
    },
  })),
  ...(refused.refusedTransactions ?? []).flatMap(({ tx, reason }) =>
    commandRefusedEvents(entityId, tx, reason, counterpartyId)),
];
