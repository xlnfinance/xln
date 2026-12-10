import { describe, expect, test } from 'bun:test';

import {
  calculateDirectionalFeePPM,
  calculateHopFee,
  MAX_ROUTING_FEE_PPM,
  sanitizeBaseFee,
  sanitizeFeePPM,
} from '../../pathfinding/fees';

describe('pathfinding fees runtime guards', () => {
  test('sanitizeFeePPM does not coerce null, empty/whitespace strings, booleans, arrays, symbols, or null-proto objects to 0', () => {
    expect(sanitizeFeePPM(null, 250)).toBe(250);
    expect(sanitizeFeePPM(undefined, 250)).toBe(250);
    expect(sanitizeFeePPM('', 250)).toBe(250);
    expect(sanitizeFeePPM('   ', 250)).toBe(250);
    expect(sanitizeFeePPM(false, 250)).toBe(250);
    expect(sanitizeFeePPM(true, 250)).toBe(250);
    expect(sanitizeFeePPM([], 250)).toBe(250);
    expect(sanitizeFeePPM({}, 250)).toBe(250);
    expect(sanitizeFeePPM(Symbol('ppm'), 250)).toBe(250);
    expect(sanitizeFeePPM(Object.create(null), 250)).toBe(250);
  });

  test('sanitizeFeePPM clamps valid numbers, numeric strings, and invalid defaultValue', () => {
    expect(sanitizeFeePPM(0, 250)).toBe(0);
    expect(sanitizeFeePPM('500', 250)).toBe(500);
    expect(sanitizeFeePPM(' 42.9 ', 250)).toBe(42);
    expect(sanitizeFeePPM(-10, 250)).toBe(0);
    expect(sanitizeFeePPM(MAX_ROUTING_FEE_PPM + 500, 250)).toBe(MAX_ROUTING_FEE_PPM);
    expect(sanitizeFeePPM('invalid', Number.NaN)).toBe(1);
    expect(sanitizeFeePPM('invalid', -5)).toBe(0);
  });

  test('sanitizeBaseFee and calculateHopFee fail closed on non-bigint runtime values without string concatenation or TypeError', () => {
    expect(sanitizeBaseFee(-5n)).toBe(0n);
    expect(sanitizeBaseFee('100' as unknown as bigint)).toBe(0n);
    expect(sanitizeBaseFee(null as unknown as bigint)).toBe(0n);
    expect(calculateHopFee(1_000_000n, 1000, '100' as unknown as bigint)).toBe(1000n);
    expect(calculateHopFee('1000000' as unknown as bigint, 1000, 5n)).toBe(5n);
    expect(calculateDirectionalFeePPM(100, '50' as unknown as bigint, 50n)).toBe(150);
  });
});
