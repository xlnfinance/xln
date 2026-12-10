import { expect, test } from 'bun:test';

import {
  assertLendingCovenant,
  settleLendingPayment,
  type LendingClock,
} from '../../../protocol/dispute/lending-covenant';

const makeValidCovenant = (overrides: Record<string, unknown> = {}) => ({
  kind: 'loan',
  tokenId: 1,
  creditorIsLeft: true,
  principal: 1000n,
  interestBps: 500,
  openedAt: 1_700_000_000_000,
  accruedAt: 1_700_000_000_000,
  accruedInterest: 0n,
  interestRemainder: 0n,
  termMs: 86_400_000,
  lateMs: 86_400_000,
  ...overrides,
});

test('assertLendingCovenant accepts valid uint16 tokenId and settles valid payment', () => {
  const covenant = makeValidCovenant({ tokenId: 65535 });
  assertLendingCovenant(covenant);
  const res = settleLendingPayment(covenant as unknown as LendingClock, 500n, 1_700_000_000_000);
  expect(res.amount).toBe(500n);
  expect(res.clock.principal).toBe(500n);
});

test('assertLendingCovenant rejects tokenId > uint16 max (65535)', () => {
  expect(() => assertLendingCovenant(makeValidCovenant({ tokenId: 65536 }))).toThrow('LENDING_COVENANT_TOKEN');
});

test('settleLendingPayment rejects non-bigint maximum with LENDING_PAYMENT_AMOUNT instead of TypeError', () => {
  const clock = makeValidCovenant() as unknown as LendingClock;
  expect(() => settleLendingPayment(clock, undefined as unknown as bigint, 1_700_000_000_000)).toThrow('LENDING_PAYMENT_AMOUNT');
  expect(() => settleLendingPayment(clock, null as unknown as bigint, 1_700_000_000_000)).toThrow('LENDING_PAYMENT_AMOUNT');
  expect(() => settleLendingPayment(clock, Number.NaN as unknown as bigint, 1_700_000_000_000)).toThrow('LENDING_PAYMENT_AMOUNT');
});

test('settleLendingPayment rejects non-safe-integer or negative timestampMs with LENDING_PAYMENT_TIMESTAMP instead of RangeError', () => {
  const clock = makeValidCovenant() as unknown as LendingClock;
  expect(() => settleLendingPayment(clock, 100n, Number.NaN)).toThrow('LENDING_PAYMENT_TIMESTAMP');
  expect(() => settleLendingPayment(clock, 100n, 1_700_000_000_000.5)).toThrow('LENDING_PAYMENT_TIMESTAMP');
  expect(() => settleLendingPayment(clock, 100n, -1)).toThrow('LENDING_PAYMENT_TIMESTAMP');
});
