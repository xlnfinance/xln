import { LIMITS, TOKENS } from '../../config/constants';
import { deriveCanonicalCrossJurisdictionMarket } from '../../extensions/cross-j';
import type { SwapOffer } from '../../types/account';

const isValidTokenId = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= TOKENS.MAX_TOKEN_ID;

export const accountSwapMarketKey = (
  offer: Pick<SwapOffer, 'giveTokenId' | 'wantTokenId' | 'crossJurisdiction'>,
): string => {
  if (!offer || typeof offer !== 'object') {
    throw new Error('SWAP_OFFER_INVALID');
  }
  if (!offer.crossJurisdiction) {
    if (!isValidTokenId(offer.giveTokenId) || !isValidTokenId(offer.wantTokenId)) {
      throw new Error('SWAP_OFFER_TOKEN_ID_INVALID');
    }
    if (offer.giveTokenId === offer.wantTokenId) {
      throw new Error('SWAP_OFFER_SELF_SWAP_INVALID');
    }
    return `same:${offer.giveTokenId}>${offer.wantTokenId}`;
  }
  const market = deriveCanonicalCrossJurisdictionMarket(offer.crossJurisdiction);
  return `${market.venueId}:${market.sourceIsBase ? 'base>quote' : 'quote>base'}`;
};

export const getAccountSwapMarketOfferCount = (
  offers: Iterable<SwapOffer>,
  candidate: Pick<SwapOffer, 'giveTokenId' | 'wantTokenId' | 'crossJurisdiction' | 'makerIsLeft'>,
): number => {
  if (!candidate || typeof candidate !== 'object') {
    throw new Error('SWAP_OFFER_INVALID');
  }
  if (typeof candidate.makerIsLeft !== 'boolean') {
    throw new Error('SWAP_OFFER_MAKER_SIDE_INVALID');
  }
  const marketKey = accountSwapMarketKey(candidate);
  let count = 0;
  for (const offer of offers) {
    if (!offer || typeof offer !== 'object') continue;
    if (offer.makerIsLeft !== candidate.makerIsLeft) continue;
    if (accountSwapMarketKey(offer) === marketKey) count += 1;
  }
  return count;
};

export const getAccountSwapMarketLimitError = (
  offers: Iterable<SwapOffer>,
  candidate: Pick<SwapOffer, 'giveTokenId' | 'wantTokenId' | 'crossJurisdiction' | 'makerIsLeft'>,
): string | undefined => {
  const count = getAccountSwapMarketOfferCount(offers, candidate);
  const limit = LIMITS.MAX_ACCOUNT_SWAP_OFFERS_PER_SIDE_PER_MARKET;
  if (count < limit) return undefined;
  return `Too many open swap offers for ${accountSwapMarketKey(candidate)} on ${candidate.makerIsLeft ? 'left' : 'right'} side: max ${limit}`;
};
