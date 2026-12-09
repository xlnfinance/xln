import { describe, expect, test } from 'bun:test';
import { LIMITS } from '../../config/constants';
import {
  accountSwapMarketKey,
  getAccountSwapMarketLimitError,
  getAccountSwapMarketOfferCount,
} from '../../account/swap/swap-limits';
import type { SwapOffer } from '../../types/account';

const makeOffer = (overrides: Partial<SwapOffer> = {}): SwapOffer => ({
  giveTokenId: 1,
  wantTokenId: 2,
  makerIsLeft: true,
  ...overrides,
} as SwapOffer);

describe('account swap limits validation hardening', () => {
  test('computes canonical key and enforces per-side market cap for valid offers', () => {
    expect(accountSwapMarketKey(makeOffer())).toBe('same:1>2');
    const full = Array.from({ length: LIMITS.MAX_ACCOUNT_SWAP_OFFERS_PER_SIDE_PER_MARKET }, () => makeOffer());
    expect(getAccountSwapMarketOfferCount(full, makeOffer())).toBe(LIMITS.MAX_ACCOUNT_SWAP_OFFERS_PER_SIDE_PER_MARKET);
    expect(getAccountSwapMarketLimitError(full, makeOffer())).toContain('Too many open swap offers');
  });

  test('does not allow non-boolean candidate.makerIsLeft to bypass market offer cap', () => {
    const full = Array.from({ length: LIMITS.MAX_ACCOUNT_SWAP_OFFERS_PER_SIDE_PER_MARKET }, () => makeOffer());
    const badCandidate = makeOffer({ makerIsLeft: undefined as unknown as boolean });
    expect(() => getAccountSwapMarketOfferCount(full, badCandidate)).toThrow('SWAP_OFFER_MAKER_SIDE_INVALID');
    expect(() => getAccountSwapMarketLimitError(full, badCandidate)).toThrow('SWAP_OFFER_MAKER_SIDE_INVALID');
  });

  test('rejects invalid token IDs and self-swaps in same-jurisdiction market keys', () => {
    expect(() => accountSwapMarketKey(makeOffer({ giveTokenId: Number.NaN }))).toThrow('SWAP_OFFER_TOKEN_ID_INVALID');
    expect(() => accountSwapMarketKey(makeOffer({ giveTokenId: -1 }))).toThrow('SWAP_OFFER_TOKEN_ID_INVALID');
    expect(() => accountSwapMarketKey(makeOffer({ wantTokenId: 70000 }))).toThrow('SWAP_OFFER_TOKEN_ID_INVALID');
    expect(() => accountSwapMarketKey(makeOffer({ giveTokenId: 3, wantTokenId: 3 }))).toThrow('SWAP_OFFER_SELF_SWAP_INVALID');
  });

  test('rejects null/non-object swap offer', () => {
    expect(() => accountSwapMarketKey(null as unknown as SwapOffer)).toThrow('SWAP_OFFER_INVALID');
  });
});
