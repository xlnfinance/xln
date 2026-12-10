import { describe, expect, test } from 'bun:test';

import {
  assertAccountLendingCovenants,
  LENDING_YEAR_MS,
  lendingExitAmount,
  renewDemandSavings,
  settleLendingPayment,
  type LendingClock,
} from '../../../protocol/dispute/lending-covenant';
import type { AccountLendingCovenant } from '../../../types/account';

const baseClock: LendingClock = {
  principal: 1_000_000n,
  interestBps: 500,
  openedAt: 1_700_000_000_000,
  accruedAt: 1_700_000_000_000,
  accruedInterest: 0n,
  interestRemainder: 0n,
  termMs: LENDING_YEAR_MS,
  lateMs: 0,
};

describe('protocol/dispute/lending-covenant runtime guards', () => {
  test('lendingExitAmount and settleLendingPayment reject NaN, fractional, negative, and infinite timestamps', () => {
    for (const badTs of [Number.NaN, -1, 1_700_000_000_000.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => lendingExitAmount(baseClock, badTs)).toThrow('LENDING_COVENANT_TIMESTAMP');
      expect(() => settleLendingPayment(baseClock, 100n, badTs)).toThrow('LENDING_COVENANT_TIMESTAMP');
    }
  });

  test('settleLendingPayment rejects non-bigint maximum values instead of bypassing <= 0n check', () => {
    for (const badMax of [undefined, null, Number.NaN, 100, '100', 0n, -5n]) {
      expect(() => settleLendingPayment(baseClock, badMax as unknown as bigint, baseClock.openedAt + 1000)).toThrow(
        'LENDING_PAYMENT_AMOUNT',
      );
    }
    const settled = settleLendingPayment(baseClock, 500_000n, baseClock.openedAt);
    expect(settled.amount).toBe(500_000n);
    expect(settled.clock.principal).toBe(500_000n);
  });

  test('renewDemandSavings fails closed on null/non-object claim and non-integer timestamp', () => {
    expect(renewDemandSavings(null as unknown as AccountLendingCovenant, 500, baseClock.openedAt + 1000)).toEqual({
      ok: false,
      reason: 'LENDING_RATE_CLOCK_OR_PRODUCT',
    });
    const demand: AccountLendingCovenant = {
      ...baseClock,
      kind: 'demand',
      tokenId: 1,
      creditorIsLeft: true,
    };
    expect(renewDemandSavings(demand, 500, baseClock.openedAt + 1.5)).toEqual({
      ok: false,
      reason: 'LENDING_RATE_CLOCK_OR_PRODUCT',
    });
    const ok = renewDemandSavings(demand, 400, baseClock.openedAt + 86_400_000);
    expect(ok.ok).toBe(true);
  });

  test('assertAccountLendingCovenants formats Symbol and null-prototype dispute receipt IDs safely', () => {
    expect(() =>
      assertAccountLendingCovenants({
        deltas: new Map(),
        lendingIntents: new Map([[Symbol('bad-id'), 'dispute-close']]),
      }),
    ).toThrow('LENDING_DISPUTE_RECEIPT_ID:[symbol]');

    expect(() =>
      assertAccountLendingCovenants({
        deltas: new Map(),
        lendingIntents: new Map([[Object.create(null), 'dispute-close']]),
      }),
    ).toThrow('LENDING_DISPUTE_RECEIPT_ID:[object]');
  });
});
