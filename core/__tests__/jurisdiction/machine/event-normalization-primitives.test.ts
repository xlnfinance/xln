import { expect, test } from 'bun:test';

import {
  isPositiveUint256,
  normalizeInt,
  normalizeMetadata,
} from '../../../jurisdiction/machine/event-normalization-primitives';

test('normalizeInt rejects unsafe number integers and normalizes -0 to 0', () => {
  expect(normalizeInt(42)).toBe(42);
  expect(normalizeInt('42')).toBe(42);
  expect(normalizeInt(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  expect(normalizeInt(Number.MAX_SAFE_INTEGER + 1)).toBe(null);
  expect(normalizeInt(1e20)).toBe(null);
  expect(normalizeInt(-1e20)).toBe(null);
  expect(Object.is(normalizeInt(-0), 0)).toBe(true);
});

test('normalizeMetadata ignores negative blockNumber consistently with logIndex and eventIndex', () => {
  const meta = normalizeMetadata({
    blockNumber: -5,
    logIndex: -1,
    eventIndex: -2,
  });
  expect(meta.blockNumber).toBe(undefined);
  expect(meta.logIndex).toBe(undefined);
  expect(meta.eventIndex).toBe(undefined);

  const valid = normalizeMetadata({
    blockNumber: 0,
    logIndex: 0,
    eventIndex: 1,
  });
  expect(valid.blockNumber).toBe(0);
  expect(valid.logIndex).toBe(0);
  expect(valid.eventIndex).toBe(1);
});

test('isPositiveUint256 returns false on malformed, non-decimal, or out-of-range strings without throwing', () => {
  expect(isPositiveUint256('1')).toBe(true);
  expect(isPositiveUint256(((1n << 256n) - 1n).toString())).toBe(true);
  expect(isPositiveUint256('0')).toBe(false);
  expect(isPositiveUint256((1n << 256n).toString())).toBe(false);
  expect(isPositiveUint256(null)).toBe(false);
  expect(isPositiveUint256('')).toBe(false);
  expect(isPositiveUint256('abc')).toBe(false);
  expect(isPositiveUint256('1.5')).toBe(false);
  expect(isPositiveUint256('0x10')).toBe(false);
  expect(isPositiveUint256(' 1 ')).toBe(false);
  expect(isPositiveUint256('+1')).toBe(false);
});
