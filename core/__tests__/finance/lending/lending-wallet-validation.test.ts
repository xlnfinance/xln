import { describe, expect, test } from 'bun:test';
import { buildLendingBorrowTx, buildLendingOfferTx, decodeLendingState, earlyCloseLoss, lendingCloseEvaluationNow } from '../../../node/api/lending/wallet';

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

  test('allows zero maxLateMs (no late interest after due date)', () => {
    const borrow = buildLendingBorrowTx({
      hubEntityId: HUB,
      tokenId: 1,
      amount: 100n,
      termId: '1m',
      maxInterestBps: 0,
      maxLateMs: 0,
    });
    expect(borrow.type).toBe('lendingBorrow');
    if (borrow.type === 'lendingBorrow') {
      expect(borrow.data.maxLateMs).toBe(0);
    }
  });

  test('rejects non-positive or non-bigint amounts, demand loans, and invalid maxLateMs', () => {
    for (const badAmount of [0n, -1n, Number.NaN as unknown as bigint, '100' as unknown as bigint]) {
      expect(() =>
        buildLendingOfferTx({ hubEntityId: HUB, tokenId: 1, amount: badAmount, termId: '1d', interestBps: 0 }),
      ).toThrow('LENDING_OFFER_AMOUNT_MUST_BE_POSITIVE');
      expect(() =>
        buildLendingBorrowTx({ hubEntityId: HUB, tokenId: 1, amount: badAmount, termId: '1d', maxInterestBps: 0, maxLateMs: 0 }),
      ).toThrow('LENDING_BORROW_AMOUNT_MUST_BE_POSITIVE');
    }
    expect(() =>
      buildLendingBorrowTx({ hubEntityId: HUB, tokenId: 1, amount: 100n, termId: 'demand', maxInterestBps: 0, maxLateMs: 60_000 }),
    ).toThrow('LENDING_LOAN_TERM_REQUIRED');
    for (const badLate of [-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
      expect(() =>
        buildLendingBorrowTx({ hubEntityId: HUB, tokenId: 1, amount: 100n, termId: '1d', maxInterestBps: 0, maxLateMs: badLate }),
      ).toThrow('LENDING_MAX_LATE_WINDOW_INVALID');
    }
  });

  test('lendingCloseEvaluationNow warns conservatively when either device or hub clock is before maturity', () => {
    const maturesAt = 1_000_000;
    const pool = { maturesAt, principalAmount: 10_000n, interestBps: 100 };

    // Device clock is ahead of maturity while hub clock is still behind it -> still warn.
    const deviceFastNow = lendingCloseEvaluationNow(maturesAt + 5_000, -60_000);
    expect(deviceFastNow).toBe(maturesAt - 55_000);
    expect(earlyCloseLoss(pool, deviceFastNow)).toEqual({ endsAt: maturesAt, interest: 100n });

    // Device clock is behind maturity while hub clock is ahead of it -> still warn.
    const deviceSlowNow = lendingCloseEvaluationNow(maturesAt - 5_000, 60_000);
    expect(deviceSlowNow).toBe(maturesAt - 5_000);
    expect(earlyCloseLoss(pool, deviceSlowNow)).toEqual({ endsAt: maturesAt, interest: 100n });

    // Both device and hub clocks are past maturity -> no warning.
    const bothPast = lendingCloseEvaluationNow(maturesAt + 10_000, -5_000);
    expect(bothPast).toBe(maturesAt + 5_000);
    expect(earlyCloseLoss(pool, bothPast)).toBeNull();

    // Missing or non-finite bankAheadMs falls back to local nowMs.
    expect(lendingCloseEvaluationNow(maturesAt, undefined)).toBe(maturesAt);
    expect(lendingCloseEvaluationNow(maturesAt, Number.NaN)).toBe(maturesAt);
    expect(lendingCloseEvaluationNow(maturesAt, Number.POSITIVE_INFINITY)).toBe(maturesAt);

    // Forward device clock jump (+60s past maturity after only 5s monotonic elapsed) still warns.
    const anchor = { hubNowMs: maturesAt - 30_000, observedMonoMs: 1_000 };
    const forwardJumpNow = lendingCloseEvaluationNow(maturesAt + 60_000, anchor, 6_000);
    expect(forwardJumpNow).toBe(maturesAt - 25_000);
    expect(earlyCloseLoss(pool, forwardJumpNow)).toEqual({ endsAt: maturesAt, interest: 100n });

    // Non-monotonic reading clamps conservatively to hubNowMs; non-finite hubNowMs falls back to nowMs.
    expect(lendingCloseEvaluationNow(maturesAt + 60_000, anchor, 500)).toBe(maturesAt - 30_000);
    expect(lendingCloseEvaluationNow(maturesAt, { hubNowMs: Number.NaN, observedMonoMs: 1_000 }, 2_000)).toBe(maturesAt);

    // Both monotonic hub projection and device clock past maturity -> null.
    expect(earlyCloseLoss(pool, lendingCloseEvaluationNow(maturesAt + 60_000, anchor, 31_000))).toBeNull();
  });

  test('decodeLendingState rejects malformed tokenId and updatedAt instead of coercing to zero', () => {
    const base = {
      hubEntityId: HUB,
      requestId: null,
      requestStatus: null,
      now: 1000,
      savings: [],
      loans: [],
      terms: [],
      facilities: [],
      totalsByToken: [{ tokenId: 1, savingsPrincipalAmount: '0', loanPrincipalAmount: '0', activePrincipalAmount: '0' }],
    };
    const pool = {
      positionId: 'lend-1111111111111111',
      hubEntityId: HUB,
      lenderEntityId: HUB,
      tokenId: 1,
      principalAmount: '100',
      closeAmount: '101',
      matured: true,
      createdAt: 1,
      termMs: 3_600_000,
      interestBps: 100,
      termId: '1h',
      status: 'open',
      updatedAt: 10,
    };
    const loan = {
      loanId: 'loan-1111111111111111',
      requestId: 'borrow-1111111111111111',
      hubEntityId: HUB,
      borrowerEntityId: HUB,
      tokenId: 1,
      principalAmount: '100',
      accruedAt: 1,
      accruedInterest: '0',
      interestRemainder: '0',
      repaymentAmount: '100',
      repaidAmount: '0',
      interestBps: 100,
      termId: '1h',
      dueAt: 3_600_001,
      openedAt: 1,
      termMs: 3_600_000,
      lateMs: 0,
      status: 'active',
    };
    for (const badTokenId of [undefined, null, 0, -1, 1.5, '1', 65_536, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => decodeLendingState({ ...base, savings: [{ ...pool, tokenId: badTokenId }] }, { hubEntityId: HUB }))
        .toThrow('LENDING_TOKEN_ID_INVALID:pool.tokenId');
      expect(() => decodeLendingState({ ...base, loans: [{ ...loan, tokenId: badTokenId }] }, { hubEntityId: HUB }))
        .toThrow('LENDING_TOKEN_ID_INVALID:loan.tokenId');
    }
    for (const badUpdatedAt of [undefined, null, -1, 1.5, '10', Number.NaN]) {
      expect(() => decodeLendingState({ ...base, savings: [{ ...pool, updatedAt: badUpdatedAt }] }, { hubEntityId: HUB }))
        .toThrow('Invalid loan clock');
    }
    expect(decodeLendingState({ ...base, savings: [{ ...pool, updatedAt: 0 }] }, { hubEntityId: HUB }).savings[0]?.updatedAt).toBe(0);
  });
});
