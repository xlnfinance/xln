import { describe, expect, test } from 'bun:test';
import { parsePositiveDecimalUnits } from '../../../protocol/boundary/positive-decimal';

describe('parsePositiveDecimalUnits decimals validation', () => {
  test('returns null instead of throwing RangeError on non-integer, NaN, Infinity, or negative decimals', () => {
    expect(parsePositiveDecimalUnits('1', NaN)).toBeNull();
    expect(parsePositiveDecimalUnits('1', Infinity)).toBeNull();
    expect(parsePositiveDecimalUnits('1', 1.5)).toBeNull();
    expect(parsePositiveDecimalUnits('1', -1)).toBeNull();
  });

  test('converts valid positive decimals accurately', () => {
    expect(parsePositiveDecimalUnits('1.25', 6)).toBe(1_250_000n);
    expect(parsePositiveDecimalUnits('5', 0)).toBe(5n);
  });
});
