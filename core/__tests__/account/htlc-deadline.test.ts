import { describe, expect, test } from 'bun:test';

import {
  isHtlcDeadlineExpired,
  isHtlcTimelockExpired,
} from '../../account/htlc-deadline';

describe('htlc-deadline runtime guards', () => {
  test('isHtlcTimelockExpired enforces strict < vs >= boundary for valid inputs', () => {
    expect(isHtlcTimelockExpired(999, 1000n)).toBe(false);
    expect(isHtlcTimelockExpired(1000, 1000n)).toBe(true);
    expect(isHtlcTimelockExpired(1001, 1000n)).toBe(true);
    expect(isHtlcTimelockExpired(0, 0n)).toBe(true);
  });

  test('isHtlcTimelockExpired fails closed on NaN, floats, negative, and coerced non-number timestamps', () => {
    for (const badTs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1000.5, '', false, null, undefined]) {
      expect(() => isHtlcTimelockExpired(badTs as unknown as number, 1000n)).toThrow(
        'HTLC_INVALID_ENTITY_TIMESTAMP',
      );
    }
  });

  test('isHtlcTimelockExpired fails closed on non-bigint or negative timelocks instead of returning false', () => {
    for (const badLock of [undefined, null, Number.NaN, 1000, '1000', -1n]) {
      expect(() => isHtlcTimelockExpired(2000, badLock as unknown as bigint)).toThrow(
        'HTLC_INVALID_TIMELOCK',
      );
    }
  });

  test('isHtlcDeadlineExpired validates deadline and clock objects', () => {
    expect(isHtlcDeadlineExpired({ timelock: 1000n, revealBeforeHeight: 5 }, { timestamp: 1000, jHeight: 1 })).toBe(true);
    expect(() => isHtlcDeadlineExpired(null as unknown as { timelock: bigint; revealBeforeHeight: number }, { timestamp: 1000, jHeight: 1 })).toThrow('HTLC_INVALID_DEADLINE');
    expect(() => isHtlcDeadlineExpired({ timelock: 1000n, revealBeforeHeight: 5 }, null as unknown as { timestamp: number; jHeight: number })).toThrow('HTLC_INVALID_CLOCK');
  });
});
