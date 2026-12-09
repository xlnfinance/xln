import { describe, expect, test } from 'bun:test';
import { parsePositiveDecimalUnits } from '../../../protocol/boundary/positive-decimal';

describe('parsePositiveDecimalUnits', () => {
  test('parses valid positive decimals into base units', () => {
    expect(parsePositiveDecimalUnits('1.25', 6)).toBe(1_250_000n);
    expect(parsePositiveDecimalUnits('42', 0)).toBe(42n);
    expect(parsePositiveDecimalUnits('1.234', 2)).toBeNull();
  });

  test('returns null instead of throwing RangeError on invalid decimals', () => {
    expect(parsePositiveDecimalUnits('1', Number.NaN)).toBeNull();
    expect(parsePositiveDecimalUnits('1', Number.POSITIVE_INFINITY)).toBeNull();
    expect(parsePositiveDecimalUnits('1', -2)).toBeNull();
    expect(parsePositiveDecimalUnits('1', 1.5)).toBeNull();
    expect(parsePositiveDecimalUnits('1', '6' as unknown as number)).toBeNull();
  });
});
