import { describe, expect, test } from 'bun:test';
import {
  decodeFields,
  isPositiveUint256,
  normalizeBigNumberish,
  normalizeInt,
  normalizeMetadata,
  normalizeString,
} from '../../../jurisdiction/machine/event-normalization-primitives';

describe('jurisdiction event normalization primitive guards', () => {
  test('rejects unsafe JS integers and scientific-notation numbers in normalizeBigNumberish and normalizeInt', () => {
    expect(normalizeBigNumberish(1e21)).toBeNull();
    expect(normalizeBigNumberish(Number.MAX_SAFE_INTEGER + 2)).toBeNull();
    expect(normalizeBigNumberish(-(Number.MAX_SAFE_INTEGER + 2))).toBeNull();

    expect(normalizeInt(1e21)).toBeNull();
    expect(normalizeInt(Number.MAX_SAFE_INTEGER + 2)).toBeNull();
    expect(normalizeInt(-(Number.MAX_SAFE_INTEGER + 2))).toBeNull();

    expect(normalizeBigNumberish(Number.MAX_SAFE_INTEGER)).toBe(String(Number.MAX_SAFE_INTEGER));
    expect(normalizeInt(42)).toBe(42);
  });

  test('isPositiveUint256 returns false instead of throwing SyntaxError on malformed strings', () => {
    expect(isPositiveUint256('not-a-number')).toBe(false);
    expect(isPositiveUint256('1e+21')).toBe(false);
    expect(isPositiveUint256('')).toBe(false);
    expect(isPositiveUint256('0')).toBe(false);
    expect(isPositiveUint256('-1')).toBe(false);
    expect(isPositiveUint256(((1n << 256n)).toString())).toBe(false);
    expect(isPositiveUint256(((1n << 256n) - 1n).toString())).toBe(true);
    expect(isPositiveUint256('1')).toBe(true);
  });

  test('normalizeMetadata rejects negative blockNumber and non-object inputs', () => {
    expect(normalizeMetadata({ blockNumber: -5, logIndex: -1, eventIndex: -2 })).toEqual({});
    expect(normalizeMetadata(null as unknown as Record<string, unknown>)).toEqual({});
    expect(
      normalizeMetadata({ blockNumber: 0, logIndex: 0, eventIndex: 1, blockHash: '0xabc' }),
    ).toEqual({ blockNumber: 0, logIndex: 0, eventIndex: 1, blockHash: '0xabc' });
  });

  test('decodeFields ignores prototype-inherited properties and rejects non-object data', () => {
    const proto = { leaked: 'from-proto' };
    const obj = Object.create(proto) as Record<string, unknown>;
    expect(decodeFields(obj, { leaked: normalizeString })).toBeNull();
    expect(decodeFields(null as unknown as Record<string, unknown>, { a: normalizeString })).toBeNull();
    expect(decodeFields({ ok: 'yes' }, { ok: normalizeString })).toEqual({ ok: 'yes' });
  });
});
