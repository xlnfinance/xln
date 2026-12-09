import { expect, test } from 'bun:test';

import {
  FinancialDataCorruptionError,
  rejectUnexpectedKeys,
  TypeSafetyViolationError,
  validateNumber,
  validateObject,
  validateString,
} from '../../../protocol/boundary/validation-primitives';

test('TypeSafetyViolationError handles Symbol, null-prototype, and throwing toString() without crashing', () => {
  expect(() => validateString(Symbol('secret'), 'field')).toThrow(TypeSafetyViolationError);
  expect(() => validateString(Object.create(null), 'field')).toThrow(TypeSafetyViolationError);
  expect(() =>
    validateNumber({ toString() { throw new Error('boom'); } }, 'amount'),
  ).toThrow(TypeSafetyViolationError);
  expect(() => validateObject(Symbol('bad'), 'obj')).toThrow(TypeSafetyViolationError);
});

test('TypeSafetyViolationError bounds oversized rejected values in error messages', () => {
  const huge = 'x'.repeat(70_000);
  let msg = '';
  try {
    validateNumber(huge, 'amount');
  } catch (err) {
    expect(err instanceof TypeSafetyViolationError).toBe(true);
    msg = (err as Error).message;
  }
  expect(msg.length < 500).toBe(true);
});

test('rejectUnexpectedKeys bounds oversized attacker-controlled key names', () => {
  const hugeKey = 'k'.repeat(70_000);
  let msg = '';
  try {
    rejectUnexpectedKeys({ [hugeKey]: 1 }, ['allowed'], 'STATE');
  } catch (err) {
    expect(err instanceof FinancialDataCorruptionError).toBe(true);
    msg = (err as Error).message;
  }
  expect(msg.length < 500).toBe(true);
});

test('validation primitives accept valid values', () => {
  expect(validateString('ok', 's')).toBe('ok');
  expect(validateNumber(42, 'n')).toBe(42);
  expect(validateObject({ a: 1 }, 'o')).toEqual({ a: 1 });
  rejectUnexpectedKeys({ a: 1 }, ['a'], 'STATE');
});
