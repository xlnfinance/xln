import { describe, expect, test } from 'bun:test';
import { buildLendingBorrowTx, buildLendingOfferTx } from '../../../node/api/lending/wallet';

const HUB = `0x${'22'.repeat(32)}`;

describe('lending wallet tx builders validate inputs loudly', () => {
  test('accepts valid offer and borrow inputs', () => {
    const offer = buildLendingOfferTx({
      hubEntityId: HUB,
      tokenId: 1,
      amount: 1_000n,
      termId: 'demand',
      interestBps: 500,
    });
    expect(offer.type).toBe('lendingOffer');
    if (offer.type === 'lendingOffer') {
      expect(offer.data.interestBps).toBe(500);
      expect(offer.data.termId).toBe('demand');
    }

    const borrow = buildLendingBorrowTx({
      hubEntityId: HUB,
      tokenId: 1,
      amount: 2_500n,
      termId: '1d',
      maxInterestBps: 750,
      maxLateMs: 86_400_000,
    });
    expect(borrow.type).toBe('lendingBorrow');
    if (borrow.type === 'lendingBorrow') {
      expect(borrow.data.maxInterestBps).toBe(750);
      expect(borrow.data.termId).toBe('1d');
    }
  });

  test('rejects malformed interest rates instead of coercing to 0%', () => {
    for (const badRate of [Number.NaN, Number.POSITIVE_INFINITY, -1, 12.5, 10_001]) {
      expect(() =>
        buildLendingOfferTx({ hubEntityId: HUB, tokenId: 1, amount: 100n, termId: '1d', interestBps: badRate }),
      ).toThrow();
      expect(() =>
        buildLendingBorrowTx({
          hubEntityId: HUB,
          tokenId: 1,
          amount: 100n,
          termId: '1d',
          maxInterestBps: badRate,
          maxLateMs: 60_000,
        }),
      ).toThrow();
    }
  });

  test('rejects non-positive amounts, demand loans, and invalid maxLateMs', () => {
    expect(() =>
      buildLendingOfferTx({ hubEntityId: HUB, tokenId: 1, amount: 0n, termId: '1d', interestBps: 0 }),
    ).toThrow('LENDING_OFFER_AMOUNT_MUST_BE_POSITIVE');
    expect(() =>
      buildLendingBorrowTx({ hubEntityId: HUB, tokenId: 1, amount: 0n, termId: '1d', maxInterestBps: 0, maxLateMs: 60_000 }),
    ).toThrow('LENDING_BORROW_AMOUNT_MUST_BE_POSITIVE');
    expect(() =>
      buildLendingBorrowTx({ hubEntityId: HUB, tokenId: 1, amount: 100n, termId: 'demand', maxInterestBps: 0, maxLateMs: 60_000 }),
    ).toThrow('LENDING_LOAN_TERM_REQUIRED');
    for (const badLate of [0, -100, 1.5, Number.NaN]) {
      expect(() =>
        buildLendingBorrowTx({ hubEntityId: HUB, tokenId: 1, amount: 100n, termId: '1d', maxInterestBps: 0, maxLateMs: badLate }),
      ).toThrow('LENDING_MAX_LATE_WINDOW_INVALID');
    }
  });
});
