/**
 * Swap-offer Account transition.
 *
 * The financial order stays visible: a free place, the signed terms, deterministic quantization,
 * the net authorization of the quantized amounts, then room on both tokens and one write.
 */

import type { AccountState, AccountTx, Delta, SwapOffer } from '../../../../../types/account';
import type { AccountDraftReplica } from '../../../../state/account-state-draft';
import { FINANCIAL, LIMITS } from '../../../../../config/constants';
import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import { isCanonicalOfferId, SWAP_OFFER_ID_REJECTION } from '../../../../../books/swap/swap-keys';
import { isOrderIdLive } from '../../../../../extensions/cross-j/pull-binding';
import {
  assertSwapNetAuthorization,
  requantizeSwapNetAuthorization,
  type SwapNetAuthorization,
} from '../../../../swap/swap-net-authorization';
import { deriveDelta } from '../../../../utils';
import type { ApplyAccountTxResult } from '../../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../../apply-result';
import { commitDeltaDraft, createDeltaDraft } from '../../../delta-utils';
import { addHold } from '../../../hold-utils';
import { prepareSwapOfferAmounts } from './quantization';

type SwapOfferTx = Extract<AccountTx, { type: 'swap_offer' }>;

/** Why this Account has no free place for one more offer. */
const offerPlaceError = (account: AccountState, offerId: string): string | undefined => {
  if (!isCanonicalOfferId(offerId)) return SWAP_OFFER_ID_REJECTION;
  if (isOrderIdLive(account, offerId)) return `Offer ${offerId} already exists`;
  return account.swapOffers.size >= LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS
    ? `Too many open same-j swap offers: max ${LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS}`
    : undefined;
};

const validDecimals = (decimals: number): boolean =>
  Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 255;

const offerTermsError = ({ data }: SwapOfferTx): string | undefined => {
  const { giveTokenId, giveTokenDecimals, giveAmount, wantTokenId, wantTokenDecimals, wantAmount, timeInForce } = data;
  if (!validDecimals(giveTokenDecimals) || !validDecimals(wantTokenDecimals)) {
    return `Invalid token decimals: give=${String(giveTokenDecimals)} want=${String(wantTokenDecimals)}`;
  }
  for (const [name, amount] of [['giveAmount', giveAmount], ['wantAmount', wantAmount]] as const) {
    if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
      return `Invalid ${name}: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`;
    }
  }
  if (data.maxFee >= wantAmount || data.minNetReceive <= 0n) return 'SWAP_NET_AUTH_INITIAL_TERMS_INVALID';
  try {
    assertSwapNetAuthorization(data, 0n, 0n, 0n, false);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (giveTokenId === wantTokenId) return `Cannot swap same token: ${giveTokenId}`;
  if (timeInForce !== undefined && ![0, 1, 2].includes(timeInForce)) {
    return `Invalid timeInForce: ${String(timeInForce)}`;
  }
  return undefined;
};

/** The offer must fit the maker's outgoing capacity in one token and its room to receive the other. */
const offerCapacityError = (
  account: AccountState,
  { makerIsLeft, giveAmount, wantAmount, wantTokenId }: SwapOffer,
  giveDelta: Delta,
  wantDelta: Delta,
): string | undefined => {
  const availableOut = deriveDelta(giveDelta, makerIsLeft).outCapacity;
  if (giveAmount > availableOut) return `Insufficient capacity: need ${giveAmount}, available ${availableOut}`;
  let reservedWant = 0n;
  for (const existing of account.swapOffers.values()) {
    if (existing.makerIsLeft === makerIsLeft && existing.wantTokenId === wantTokenId) reservedWant += existing.wantAmount;
  }
  const wantInCapacity = deriveDelta(wantDelta, makerIsLeft).inCapacity;
  const availableIn = wantInCapacity > reservedWant ? wantInCapacity - reservedWant : 0n;
  return wantAmount > availableIn
    ? `Insufficient receive capacity for wantToken ${wantTokenId}: need ${wantAmount}, available ${availableIn}`
    : undefined;
};

export const handleSwapOffer = async (
  { state }: AccountDraftReplica,
  tx: SwapOfferTx,
  byLeft: boolean,
  currentHeight: number,
): Promise<ApplyAccountTxResult> => {
  const { offerId, giveTokenId, giveTokenDecimals, wantTokenId, wantTokenDecimals, timeInForce } = tx.data;
  const admissionError = offerPlaceError(state, offerId) ?? offerTermsError(tx);
  if (admissionError) return accountTxValidationRejected(admissionError);
  const quantized = prepareSwapOfferAmounts(tx);
  if (!quantized.ok) return accountTxValidationRejected(quantized.message);
  const { priceTicks, effectiveGiveAmount: giveAmount, effectiveWantAmount: wantAmount } = quantized.prepared;
  let authorization: SwapNetAuthorization;
  try {
    authorization = requantizeSwapNetAuthorization(tx.data, giveAmount, wantAmount);
  } catch (error) {
    return accountTxValidationRejected(error instanceof Error ? error.message : String(error));
  }
  const offer: SwapOffer = {
    offerId,
    giveTokenId,
    giveTokenDecimals,
    giveAmount,
    wantTokenId,
    wantTokenDecimals,
    wantAmount,
    ...authorization,
    priceTicks,
    ...(timeInForce !== undefined ? { timeInForce } : {}),
    makerIsLeft: byLeft,
    createdHeight: currentHeight,
  };
  // Holds and swapOffers are both hashed Account state. Validation and commit
  // therefore run this same mutation path; a validation-only shadow path would
  // produce a different AccountFrame root.
  const giveDelta = createDeltaDraft(state, giveTokenId);
  const wantDelta = createDeltaDraft(state, wantTokenId);
  const roomError = offerCapacityError(state, offer, giveDelta, wantDelta)
    ?? addHold(giveDelta, byLeft ? 'left' : 'right', giveAmount);
  if (roomError) return accountTxValidationRejected(roomError);
  commitDeltaDraft(state, giveDelta);
  // Both token indexes must exist in the signed dispute proof, even
  // before the first fill creates a receiving balance.
  if (!state.deltas.has(wantTokenId)) commitDeltaDraft(state, wantDelta);
  state.swapOffers.put(offerId, offer);
  return accountTxApplied([
    `📊 Swap offer created: ${offerId.slice(0, 8)}... give ${giveAmount} token${giveTokenId} for ${wantAmount} token${wantTokenId}`,
  ]);
};
