import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import type { AccountState, AccountTx } from '../../../../../types/account';
import { FINANCIAL, LIMITS } from '../../../../../config/constants';
import { getAccountSwapMarketLimitError } from '../../../../swap/swap-limits';
import { assertSwapNetAuthorization } from '../../../../swap/swap-net-authorization';
import { isCanonicalOfferId, SWAP_OFFER_ID_REJECTION } from '../../../../../books/swap/swap-keys';
import { assertCrossJurisdictionSwapRoute } from '../../../../../extensions/cross-j/route-shape';
import { deriveCanonicalCrossJurisdictionMarket } from '../../../../../extensions/cross-j/market';

export type SwapOfferTx = Extract<AccountTx, { type: 'swap_offer' }>;

export type SwapOfferAdmission = {
  leftEntity: string;
  rightEntity: string;
  makerIsLeft: boolean;
};

const requireSwapOffers = (account: AccountState): NonNullable<AccountState['swapOffers']> => {
  if (!account.swapOffers) throw new Error('ACCOUNT_SWAP_OFFERS_MISSING');
  return account.swapOffers;
};

/** Why this Account has no free place for one more offer, or null. */
export const validateOfferCapacityLimits = (account: AccountState, tx: SwapOfferTx): string | null => {
  const { offerId, crossJurisdiction } = tx.data;
  if (!isCanonicalOfferId(offerId)) return SWAP_OFFER_ID_REJECTION;
  const swapOffers = requireSwapOffers(account);
  if (swapOffers.has(offerId)) return `Offer ${offerId} already exists`;
  if (swapOffers.size >= LIMITS.MAX_ACCOUNT_SWAP_OFFERS) {
    return `Too many open swap offers: max ${LIMITS.MAX_ACCOUNT_SWAP_OFFERS}`;
  }
  const offers = Array.from(swapOffers.values());
  const sameJurisdictionCount = offers.filter(offer => !offer.crossJurisdiction).length;
  if (!crossJurisdiction && sameJurisdictionCount >= LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS) {
    return `Too many open same-j swap offers: max ${LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS}`;
  }
  const crossJurisdictionCount = offers.length - sameJurisdictionCount;
  if (crossJurisdiction && crossJurisdictionCount >= LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS) {
    return `Too many open cross-j swap offers: max ${LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS}`;
  }
  return null;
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
    crossJurisdiction,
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
  // Cross-j settlement has no fee-bearing resolve path: its paired Pulls commit
  // the exact gross source and target amounts. Enforce that invariant again at
  // Account admission because a current board may submit AccountTx directly,
  // bypassing the Entity command planner that normally constructs these terms.
  if (crossJurisdiction && (tx.data.maxFee !== 0n || tx.data.minNetReceive !== wantAmount)) {
    return 'CROSS_J_SWAP_NET_AUTH_INVALID';
  }
  if (giveTokenId === wantTokenId && !crossJurisdiction) {
    return `Cannot swap same token: ${giveTokenId}`;
  }
  // The account-tx schema only proves `crossJurisdiction` is a record. Every
  // field read below (makerEntityId, source.counterpartyEntityId, legs, pulls,
  // jurisdictions) is peer-authored, so decode the exact route shape and its
  // canonical market first: a malformed route is this tx's rejection, never a
  // TypeError or market-derivation throw that halts the Runtime.
  if (crossJurisdiction) {
    try {
      assertCrossJurisdictionSwapRoute(crossJurisdiction, 'CROSS_J_SWAP_OFFER_ROUTE');
      deriveCanonicalCrossJurisdictionMarket(crossJurisdiction);
    } catch (error) {
      return `CROSS_J_SWAP_OFFER_ROUTE_INVALID:${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (
    crossJurisdiction &&
    (crossJurisdiction.status !== 'resting' || !crossJurisdiction.sourcePull || !crossJurisdiction.targetPull)
  ) {
    return 'Cross-j swap must be prepared before entering the book';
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
  const limitError = validateOfferCapacityLimits(account, tx);
  if (limitError) return { ok: false, message: limitError };
  const shapeError = validateOfferShape(tx);
  if (shapeError) return { ok: false, message: shapeError };
  const { leftEntity, rightEntity } = account;
  const proposerEntityId = byLeft ? leftEntity : rightEntity;
  const route = tx.data.crossJurisdiction;
  const makerIsLeft = route ? route.makerEntityId.toLowerCase() === leftEntity.toLowerCase() : byLeft;
  const makerEntityId = makerIsLeft ? leftEntity : rightEntity;
  if (
    route &&
    (route.makerEntityId.toLowerCase() !== makerEntityId.toLowerCase() ||
      ![route.makerEntityId, route.source.counterpartyEntityId].some(
        entityId => entityId.toLowerCase() === proposerEntityId.toLowerCase(),
      ))
  ) {
    return { ok: false, message: 'Cross-j swap proposer must be the maker or source hub' };
  }
  const marketLimitError = getAccountSwapMarketLimitError(requireSwapOffers(account).values(), {
    giveTokenId: tx.data.giveTokenId,
    wantTokenId: tx.data.wantTokenId,
    ...(route ? { crossJurisdiction: route } : {}),
    makerIsLeft,
  });
  if (marketLimitError) return { ok: false, message: marketLimitError };
  return { ok: true, admission: { leftEntity, rightEntity, makerIsLeft } };
};
