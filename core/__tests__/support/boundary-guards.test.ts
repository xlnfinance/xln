import { describe, expect, test } from 'bun:test';
import { errorMessage, exactKeys, normalizeEntityRef } from '../../support/boundary-guards';

describe('boundary-guards', () => {
  test('errorMessage handles Error, Symbol, and null-prototype objects without throwing', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(Symbol('sym'))).toBe('Symbol(sym)');
    expect(errorMessage(Object.create(null))).toBe('[object Object]');
  });

  test('normalizeEntityRef returns empty string for non-strings instead of coercing or throwing', () => {
    expect(normalizeEntityRef('  0xAbCd  ')).toBe('0xabcd');
    expect(normalizeEntityRef({})).toBe('');
    expect(normalizeEntityRef(Symbol('x'))).toBe('');
    expect(normalizeEntityRef(Object.create(null))).toBe('');
  });

  test('exactKeys rejects non-record inputs with the provided error code', () => {
    expect(() => exactKeys(null as unknown as Record<string, unknown>, ['a'], 'TEST_REC')).toThrow('TEST_REC');
    expect(() => exactKeys([] as unknown as Record<string, unknown>, ['a'], 'TEST_REC')).toThrow('TEST_REC');
  });
});
