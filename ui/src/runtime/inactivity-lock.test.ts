import { expect, test } from 'bun:test';
import {
  INACTIVITY_LOCK_MAX_MINUTES,
  normalizeInactivityLockMinutes,
  shouldLockForInactivity,
} from './inactivity-lock';

test('normalizeInactivityLockMinutes defaults to 0 (never auto-lock) and validates bounds', () => {
  expect(normalizeInactivityLockMinutes(null)).toBe(0);
  expect(normalizeInactivityLockMinutes('')).toBe(0);
  expect(normalizeInactivityLockMinutes(undefined)).toBe(0);
  expect(normalizeInactivityLockMinutes(-5)).toBe(0);
  expect(normalizeInactivityLockMinutes(NaN)).toBe(0);
  expect(normalizeInactivityLockMinutes(1.5)).toBe(0);
  expect(normalizeInactivityLockMinutes('0')).toBe(0);
  expect(normalizeInactivityLockMinutes('15')).toBe(15);
  expect(normalizeInactivityLockMinutes(60)).toBe(60);
  expect(normalizeInactivityLockMinutes(999_999)).toBe(INACTIVITY_LOCK_MAX_MINUTES);
});

test('shouldLockForInactivity never locks when timeout is 0 or invalid', () => {
  const start = 1_000_000;
  const dayLater = start + 86_400_000;
  expect(shouldLockForInactivity(dayLater, start, 0)).toBe(false);
  expect(shouldLockForInactivity(dayLater, start, -1)).toBe(false);
  expect(shouldLockForInactivity(dayLater, start, NaN)).toBe(false);
  expect(shouldLockForInactivity(NaN, start, 5)).toBe(false);
  expect(shouldLockForInactivity(dayLater, NaN, 5)).toBe(false);
});

test('shouldLockForInactivity locks precisely once elapsed time reaches configured minutes', () => {
  const start = 1_000_000;
  expect(shouldLockForInactivity(start + 4 * 60_000 + 59_999, start, 5)).toBe(false);
  expect(shouldLockForInactivity(start + 5 * 60_000, start, 5)).toBe(true);
  expect(shouldLockForInactivity(start + 60 * 60_000, start, 5)).toBe(true);
});
