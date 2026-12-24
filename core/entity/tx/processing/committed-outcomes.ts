import type { AccountFrame, AccountTx } from '../../../types/account';
import type { EntityCandidateEffect } from '../../types';
import { isLeftEntity } from '../../../protocol/identity/entity-id';

type RuntimeEvent = Extract<EntityCandidateEffect, { kind: 'runtimeEvent' }>;

const sameEntity = (left: string | undefined, right: string): boolean => left?.toLowerCase() === right.toLowerCase();

/** The bilateral commit already validated these exact execution amounts. A proposal or a balance change is not a fill. */
const orderOutcome = (
  entityId: string,
  counterpartyId: string,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  { data }: Extract<AccountTx, { type: 'swap_resolve' }>,
): RuntimeEvent => {
  const filled = data.giveAmount > 0n;
  return {
    kind: 'runtimeEvent',
    eventName: filled ? 'SwapFilled' : 'SwapClosed',
    data: {
      entityId,
      counterpartyId,
      // Only the other side may resolve an order, so the proposer of this frame never owns it.
      makerEntityId: isLeftEntity(entityId, counterpartyId) === proposerIsLeft ? counterpartyId : entityId,
      offerId: data.offerId,
      accountHeight: frame.height,
      accountFrameHash: frame.stateHash,
      giveTokenId: data.giveTokenId,
      wantTokenId: data.wantTokenId,
      ...(filled ? { giveAmount: data.giveAmount, wantAmount: data.wantAmount, feeAmount: data.feeAmount } : {}),
      remainingGiveAmount: data.expectedRestingGiveAmount - data.giveAmount,
      closed: data.cancelRemainder,
      ...(data.comment ? { reason: data.comment } : {}),
    },
  };
};

/**
 * What a committed Account frame ended for the person who gave the command.
 * The frame leaves only new balances behind, so the wallet learns the outcome from these events.
 */
export const committedOutcomeEvents = (
  entityId: string,
  counterpartyId: string,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  accountTx: AccountTx,
): RuntimeEvent[] => {
  if (accountTx.type === 'swap_resolve') {
    return [orderOutcome(entityId, counterpartyId, frame, proposerIsLeft, accountTx)];
  }
  if (accountTx.type !== 'direct_payment') return [];
  const { data } = accountTx;
  // The gateway of a "Trusted" payment signs the second leg; that leg is not a payment of its own.
  if (!sameEntity(data.fromEntityId, entityId) || sameEntity(data.trustedGatewayEntityId, entityId)) return [];
  return [{
    kind: 'runtimeEvent',
    eventName: 'PaymentSent',
    data: {
      entityId,
      counterpartyId,
      targetEntityId: data.route.at(-1) ?? data.toEntityId,
      tokenId: data.tokenId,
      amount: data.amount,
      deliveryMode: data.deliveryMode,
    },
  }];
};
