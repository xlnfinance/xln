import { describe, expect, test } from 'bun:test';

import { MAX_ROUTING_FEE_PPM, sanitizeFeePPM } from '../../pathfinding/fees';

describe('sanitizeFeePPM', () => {
  test('falls back to defaultValue for null, empty/whitespace strings, booleans, objects, and symbols', () => {
    for (const invalid of [null, undefined, '', '   ', false, true, [], {}, Symbol('fee'), NaN, Infinity, -Infinity]) {
      expect(sanitizeFeePPM(invalid, 500)).toBe(500);
    }
  });

  test('accepts valid numbers and numeric strings and clamps to [0, MAX_ROUTING_FEE_PPM]', () => {
    expect(sanitizeFeePPM(0, 500)).toBe(0);
    expect(sanitizeFeePPM('0', 500)).toBe(0);
    expect(sanitizeFeePPM(' 250 ', 500)).toBe(250);
    expect(sanitizeFeePPM(-10, 500)).toBe(0);
    expect(sanitizeFeePPM(2_000_000, 500)).toBe(MAX_ROUTING_FEE_PPM);
  });
});
