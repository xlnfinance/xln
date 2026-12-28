import type { AccountTx } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityTxHandler, EntityTxReducerResult } from '../../apply';
import { refuse } from '../../processing/failures';
import { queueAccountTx } from '../../processing/results';

const queueSwapRequest = (
  newState: EntityState,
  accountId: string,
  action: string,
  tx: AccountTx,
): EntityTxReducerResult => {
  if (!newState.accounts.has(accountId)) {
    throw refuse('SWAP_REQUEST_ACCOUNT_MISSING', action, `entity=${newState.entityId}`, `counterparty=${accountId}`);
  }
  return queueAccountTx(newState, accountId, tx);
};

export const handlePlaceSwapOfferRequest: EntityTxHandler<'placeSwapOffer'> = (newState, { type, data }) => {
  const { counterpartyEntityId, offerId, giveTokenId, giveTokenDecimals, giveAmount, wantTokenId, wantTokenDecimals, wantAmount, maxFee, minNetReceive, priceTicks, timeInForce } =
    data;
  return queueSwapRequest(newState, counterpartyEntityId, type, {
    type: 'swap_offer',
    data: {
      offerId,
      giveTokenId,
      giveTokenDecimals,
      giveAmount,
      wantTokenId,
      wantTokenDecimals,
      wantAmount,
      maxFee,
      minNetReceive,
      ...(priceTicks !== undefined ? { priceTicks } : {}),
      ...(timeInForce !== undefined ? { timeInForce } : {}),
    },
  });
};

export const handleCancelSwapRequest: EntityTxHandler<'proposeCancelSwap'> = (newState, { type, data }) =>
  queueSwapRequest(newState, data.counterpartyEntityId, type, {
    type: 'swap_cancel_request',
    data: { offerId: data.offerId },
  });
