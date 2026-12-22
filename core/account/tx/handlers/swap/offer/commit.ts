import type { SwapOffer } from '../../../../../types/account';
import type { AccountDraftReplica } from '../../../../state/account-state-draft';
import type { ApplyAccountTxResult } from '../../../apply-types';
import { accountTxSwapOfferCreated, accountTxValidationRejected } from '../../../apply-result';
import { deriveDelta } from '../../../../utils';
import { commitDeltaDraft, createDeltaDraft } from '../../../delta-utils';
import { addHold } from '../../../hold-utils';
import type { SwapOfferAdmission, SwapOfferTx } from './admission';
import type { PreparedSwapOfferAmounts } from './quantization';
import {
  requantizeSwapNetAuthorization,
  type SwapNetAuthorization,
} from '../../../../swap/swap-net-authorization';

const capacityError = (
  account: AccountDraftReplica,
  giveDelta: ReturnType<typeof createDeltaDraft>,
  wantDelta: ReturnType<typeof createDeltaDraft>,
  makerIsLeft: boolean,
  wantTokenId: number,
  effectiveGiveAmount: bigint,
  effectiveWantAmount: bigint,
): string | null => {
  const availableOut = deriveDelta(giveDelta, makerIsLeft).outCapacity;
  if (effectiveGiveAmount > availableOut) {
    return `Insufficient capacity: need ${effectiveGiveAmount}, available ${availableOut}`;
  }
  let reservedWant = 0n;
  for (const existing of account.state.swapOffers.values()) {
    if (existing.makerIsLeft === makerIsLeft && existing.wantTokenId === wantTokenId) {
      reservedWant += existing.wantAmount;
    }
  }
  const wantInCapacity = deriveDelta(wantDelta, makerIsLeft).inCapacity;
  const availableIn = wantInCapacity > reservedWant ? wantInCapacity - reservedWant : 0n;
  if (effectiveWantAmount > availableIn) {
    return `Insufficient receive capacity for wantToken ${wantTokenId}: need ${effectiveWantAmount}, available ${availableIn}`;
  }
  return null;
};

export const commitSwapOffer = (
  account: AccountDraftReplica,
  tx: SwapOfferTx,
  admission: SwapOfferAdmission,
  prepared: PreparedSwapOfferAmounts,
  currentHeight: number,
): ApplyAccountTxResult => {
  const {
    offerId, giveTokenId, giveTokenDecimals, wantTokenId, wantTokenDecimals,
    timeInForce,
  } = tx.data;
  const { priceTicks, effectiveGiveAmount, effectiveWantAmount } = prepared;
  let authorization: SwapNetAuthorization;
  try {
    authorization = requantizeSwapNetAuthorization(
      tx.data,
      effectiveGiveAmount,
      effectiveWantAmount,
    );
  } catch (error) {
    return accountTxValidationRejected(
      error instanceof Error ? error.message : String(error),
      [],
    );
  }
  const delta = createDeltaDraft(account.state, giveTokenId);
  const wantDelta = createDeltaDraft(account.state, wantTokenId);
  // The offer must fit both the maker's outgoing giveToken capacity and incoming wantToken receive room.
  const capErr = capacityError(
    account, delta, wantDelta, admission.makerIsLeft, wantTokenId, effectiveGiveAmount, effectiveWantAmount,
  );
  if (capErr) return accountTxValidationRejected(capErr, []);
  const offer: SwapOffer = {
    offerId,
    giveTokenId,
    giveTokenDecimals,
    giveAmount: effectiveGiveAmount,
    wantTokenId,
    wantTokenDecimals,
    wantAmount: effectiveWantAmount,
    ...authorization,
    priceTicks,
    ...(timeInForce !== undefined ? { timeInForce } : {}),
    makerIsLeft: admission.makerIsLeft,
    createdHeight: currentHeight,
  };
  // Holds and swapOffers are both hashed Account state. Validation and commit
  // therefore run this same mutation path; a validation-only shadow path would
  // produce a different AccountFrame root.
  const holdError = addHold(delta, admission.makerIsLeft ? 'left' : 'right', effectiveGiveAmount);
  if (holdError) return accountTxValidationRejected(holdError, []);
  commitDeltaDraft(account.state, delta);
  // Both token indexes must exist in the signed dispute proof, even
  // before the first fill creates a receiving balance.
  if (!account.state.deltas.has(wantTokenId)) {
    commitDeltaDraft(account.state, wantDelta);
  }
  account.state.swapOffers.put(offerId, offer);
  const events = [
    `📊 Swap offer created: ${offerId.slice(0, 8)}... give ` +
      `${effectiveGiveAmount} token${giveTokenId} for ` +
      `${effectiveWantAmount} token${wantTokenId}`,
  ];
  return accountTxSwapOfferCreated(events, {
    offerId,
    makerIsLeft: admission.makerIsLeft,
    fromEntity: admission.leftEntity,
    toEntity: admission.rightEntity,
    createdHeight: currentHeight,
    giveTokenId,
    giveTokenDecimals,
    giveAmount: effectiveGiveAmount,
    wantTokenId,
    wantTokenDecimals,
    wantAmount: effectiveWantAmount,
    ...authorization,
    priceTicks,
    ...(timeInForce !== undefined ? { timeInForce } : {}),
  });
};
