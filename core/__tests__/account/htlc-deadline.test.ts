import { expect, test } from 'bun:test';

import { isHtlcDeadlineExpired, isHtlcTimelockExpired } from '../../account/htlc-deadline';

test('isHtlcTimelockExpired compares valid non-negative safe integer timestamp against non-negative bigint timelock', () => {
  expect(isHtlcTimelockExpired(100, 101n)).toBe(false);
  expect(isHtlcTimelockExpired(100, 100n)).toBe(true);
  expect(isHtlcTimelockExpired(101, 100n)).toBe(true);
  expect(isHtlcDeadlineExpired({ timelock: 100n, revealBeforeHeight: 5 }, { timestamp: 100, jHeight: 1 })).toBe(true);
});

test('isHtlcTimelockExpired rejects non-integer, negative, and unsafe entityTimestamp with HTLC_TIMESTAMP_INVALID', () => {
  expect(() => isHtlcTimelockExpired(NaN, 100n)).toThrow('HTLC_TIMESTAMP_INVALID');
  expect(() => isHtlcTimelockExpired(Infinity, 100n)).toThrow('HTLC_TIMESTAMP_INVALID');
  expect(() => isHtlcTimelockExpired(100.5, 100n)).toThrow('HTLC_TIMESTAMP_INVALID');
  expect(() => isHtlcTimelockExpired(-1, 100n)).toThrow('HTLC_TIMESTAMP_INVALID');
  expect(() => isHtlcTimelockExpired(Number.MAX_SAFE_INTEGER + 1, 100n)).toThrow('HTLC_TIMESTAMP_INVALID');
  expect(() => isHtlcTimelockExpired('100' as unknown as number, 100n)).toThrow('HTLC_TIMESTAMP_INVALID');
});

test('isHtlcTimelockExpired rejects non-bigint or negative timelock instead of silently returning false', () => {
  expect(() => isHtlcTimelockExpired(100, undefined as unknown as bigint)).toThrow('HTLC_TIMELOCK_INVALID');
  expect(() => isHtlcTimelockExpired(100, NaN as unknown as bigint)).toThrow('HTLC_TIMELOCK_INVALID');
  expect(() => isHtlcTimelockExpired(100, '100' as unknown as bigint)).toThrow('HTLC_TIMELOCK_INVALID');
  expect(() => isHtlcTimelockExpired(100, -1n)).toThrow('HTLC_TIMELOCK_INVALID');
});
