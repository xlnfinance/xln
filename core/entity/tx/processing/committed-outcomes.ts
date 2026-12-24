import type { AccountFrame, AccountInput, AccountTx } from '../../../types/account';
import { accountInputProposal } from '../../../account/consensus/flush';
import { collateralRequestId } from '../../../account/tx/handlers/rebalance/request-collateral';
import type { EntityCandidateEffect, EntityState } from '../../types';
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
 * The journal makes its rows from received frames, and a received frame is no fact yet: this side may refuse it, or its
 * own frame may win. The record of the frame that did not commit takes those rows away.
 */
export const uncommittedFrameEvents = (entityId: string, input: AccountInput): RuntimeEvent[] => {
  const frame = accountInputProposal(input)?.frame;
  return frame ? [{
    kind: 'runtimeEvent',
    eventName: 'AccountFrameNotCommitted',
    data: { entityId, counterpartyId: input.fromEntityId, accountFrameHash: frame.stateHash },
  }] : [];
};

/** The wallet may ask for collateral by itself, so the person must learn the fee. A request that the frame skipped took none. */
export const collateralRequestedEvents = (
  { entityId, accounts }: EntityState,
  counterpartyId: string,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  accountTx: AccountTx,
): RuntimeEvent[] => {
  if (accountTx.type !== 'request_collateral' || isLeftEntity(entityId, counterpartyId) !== proposerIsLeft) return [];
  const { tokenId } = accountTx.data;
  const request = accounts.get(counterpartyId)?.state.requestedRebalanceFeeState.get(tokenId);
  if (request?.requestId !== collateralRequestId(proposerIsLeft, tokenId, frame.height)) return [];
  const { requestId, requestedAmount: amount, feePaidUpfront: feeAmount } = request;
  return [{ kind: 'runtimeEvent', eventName: 'CollateralRequested', data: { entityId, counterpartyId, requestId, tokenId, amount, feeAmount } }];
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
