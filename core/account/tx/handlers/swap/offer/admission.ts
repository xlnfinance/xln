import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import type { AccountState, AccountTx } from '../../../../../types/account';
import { FINANCIAL, LIMITS } from '../../../../../config/constants';
import { assertSwapNetAuthorization } from '../../../../swap/swap-net-authorization';
import { isCanonicalOfferId, SWAP_OFFER_ID_REJECTION } from '../../../../../books/swap/swap-keys';
import { isOrderIdLive } from '../../../../../extensions/cross-j/pull-binding';

export type SwapOfferTx = Extract<AccountTx, { type: 'swap_offer' }>;

export type SwapOfferAdmission = {
  leftEntity: string;
  rightEntity: string;
  makerIsLeft: boolean;
};

/** Why this Account has no free place for one more offer, or null. */
const offerPlaceError = (account: AccountState, offerId: string): string | null => {
  if (!isCanonicalOfferId(offerId)) return SWAP_OFFER_ID_REJECTION;
  if (isOrderIdLive(account, offerId)) return `Offer ${offerId} already exists`;
  return account.swapOffers.size >= LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS
    ? `Too many open same-j swap offers: max ${LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS}`
    : null;
};

const validateOfferShape = (tx: SwapOfferTx): string | null => {
  const {
    giveTokenId,
    giveTokenDecimals,
    giveAmount,
    wantTokenId,
    wantTokenDecimals,
    wantAmount,
    timeInForce,
  } = tx.data;
  if (
    !Number.isSafeInteger(giveTokenDecimals) ||
    giveTokenDecimals < 0 ||
    giveTokenDecimals > 255 ||
    !Number.isSafeInteger(wantTokenDecimals) ||
    wantTokenDecimals < 0 ||
    wantTokenDecimals > 255
  ) {
    return `Invalid token decimals: give=${String(giveTokenDecimals)} want=${String(wantTokenDecimals)}`;
  }
  if (giveAmount < FINANCIAL.MIN_PAYMENT_AMOUNT || giveAmount > UINT256_MAX) {
    return `Invalid giveAmount: ${giveAmount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`;
  }
  if (wantAmount < FINANCIAL.MIN_PAYMENT_AMOUNT || wantAmount > UINT256_MAX) {
    return `Invalid wantAmount: ${wantAmount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`;
  }
  if (tx.data.maxFee >= wantAmount || tx.data.minNetReceive <= 0n) {
    return 'SWAP_NET_AUTH_INITIAL_TERMS_INVALID';
  }
  try {
    assertSwapNetAuthorization(tx.data, 0n, 0n, 0n, false);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (giveTokenId === wantTokenId) {
    return `Cannot swap same token: ${giveTokenId}`;
  }
  if (timeInForce !== undefined && ![0, 1, 2].includes(timeInForce)) {
    return `Invalid timeInForce: ${String(timeInForce)}`;
  }
  return null;
};

export type SwapOfferAdmissionResult = { ok: true; admission: SwapOfferAdmission } | { ok: false; message: string };

export const validateSwapOfferAdmission = (
  account: AccountState,
  tx: SwapOfferTx,
  byLeft: boolean,
): SwapOfferAdmissionResult => {
  const limitError = offerPlaceError(account, tx.data.offerId);
  if (limitError) return { ok: false, message: limitError };
  const shapeError = validateOfferShape(tx);
  if (shapeError) return { ok: false, message: shapeError };
  return { ok: true, admission: { leftEntity: account.leftEntity, rightEntity: account.rightEntity, makerIsLeft: byLeft } };
};
