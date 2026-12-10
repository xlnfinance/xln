import { describe, expect, test } from 'bun:test';
import { decodeRuntimeId, normalizeRuntimeId } from '../../../protocol/identity/runtime-id';

describe('runtime-id', () => {
  test('decodes valid EVM runtime address', () => {
    const addr = '0xabcdef1111111111111111111111111111111111';
    expect(normalizeRuntimeId('  0xABCDEF1111111111111111111111111111111111  ')).toBe(addr);
    expect(decodeRuntimeId(addr)).toBe(addr);
  });

  test('throws RUNTIME_ID_INVALID instead of TypeError on Symbol and null-prototype inputs', () => {
    expect(() => decodeRuntimeId(Symbol('rt'))).toThrow(/RUNTIME_ID_INVALID/);
    expect(() => decodeRuntimeId(Object.create(null))).toThrow(/RUNTIME_ID_INVALID/);
  });
});
