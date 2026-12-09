import { describe, expect, test } from 'bun:test';
import {
  calculateHopRevealHeight,
  calculateHopTimelock,
  calculateRequiredInboundForDesiredForward,
} from '../../protocol/htlc/utils';

describe('HTLC protocol utility bounds and runtime type guards', () => {
  test('calculateRequiredInboundForDesiredForward rejects non-bigint runtime inputs with HTLC_QUOTE_FEE_INVALID', () => {
    expect(calculateRequiredInboundForDesiredForward(100n, 1_000, 5n)).toBe(105n);
    for (const bad of [100, '100', NaN, null, undefined, true]) {
      expect(() => calculateRequiredInboundForDesiredForward(bad as unknown as bigint, 0, 0n))
        .toThrow('HTLC_QUOTE_FEE_INVALID');
      expect(() => calculateRequiredInboundForDesiredForward(100n, 0, bad as unknown as bigint))
        .toThrow('HTLC_QUOTE_FEE_INVALID');
    }
  });

  test('calculateHopTimelock rejects invalid baseTimelock and timelock underflow', () => {
    expect(calculateHopTimelock(100_000n, 0, 31_337)).toBe(100_000n);
    expect(calculateHopTimelock(100_000n, 2, 31_337)).toBe(80_000n);

    expect(() => calculateHopTimelock(-1n, 0, 31_337)).toThrow('HTLC_BASE_TIMELOCK_INVALID');
    expect(() => calculateHopTimelock(100_000 as unknown as bigint, 0, 31_337)).toThrow('HTLC_BASE_TIMELOCK_INVALID');
    // 2 hops * 10_000ms = 20_000ms > 15_000ms must fail instead of returning -5_000n.
    expect(() => calculateHopTimelock(15_000n, 2, 31_337)).toThrow('HTLC_TIMELOCK_UNDERFLOW');
  });

  test('calculateHopRevealHeight rejects negative/non-integer inputs and hopIndex > totalHops', () => {
    const hop0 = calculateHopRevealHeight(100, 0, 3, 2_000, 31_337);
    const hop3 = calculateHopRevealHeight(100, 3, 3, 2_000, 31_337);
    expect(hop0).toBeGreaterThan(100);
    expect(hop3).toBe(100);

    expect(() => calculateHopRevealHeight(100, 4, 3, 2_000, 31_337)).toThrow('HTLC_REVEAL_HEIGHT_INVALID');
    expect(() => calculateHopRevealHeight(-1, 0, 3, 2_000, 31_337)).toThrow('HTLC_REVEAL_HEIGHT_INVALID');
    expect(() => calculateHopRevealHeight(100, -1, 3, 2_000, 31_337)).toThrow('HTLC_REVEAL_HEIGHT_INVALID');
    expect(() => calculateHopRevealHeight(Number.NaN, 0, 3, 2_000, 31_337)).toThrow('HTLC_REVEAL_HEIGHT_INVALID');
    expect(() => calculateHopRevealHeight(100, 1.5, 3, 2_000, 31_337)).toThrow('HTLC_REVEAL_HEIGHT_INVALID');
  });
});
