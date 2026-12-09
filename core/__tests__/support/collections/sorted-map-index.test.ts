import { describe, expect, test } from 'bun:test';
import { sortedStringMapStartIndex } from '../../../support/collections/sorted-map-index';

describe('sortedStringMapStartIndex', () => {
  const keys = ['a', 'b', 'c', 'd', 'e'];

  test('computes valid page start indexes and clamps to keys.length', () => {
    expect(sortedStringMapStartIndex(keys, '', 0, 2)).toBe(0);
    expect(sortedStringMapStartIndex(keys, '', 1, 2)).toBe(2);
    expect(sortedStringMapStartIndex(keys, '', 10, 2)).toBe(5);
  });

  test('does not return negative, NaN, or fractional indexes for invalid limits', () => {
    expect(sortedStringMapStartIndex(keys, '', 1, -10)).toBe(0);
    expect(sortedStringMapStartIndex(keys, '', 1, Number.NaN)).toBe(0);
    expect(sortedStringMapStartIndex(keys, '', 1, 1.5)).toBe(0);
    expect(sortedStringMapStartIndex(keys, '', 1, Number.POSITIVE_INFINITY)).toBe(0);
  });

  test('falls back to cursor lookup when pageIndex is negative', () => {
    expect(sortedStringMapStartIndex(keys, 'b', -1, 2)).toBe(2);
  });
});
