import { expect, test } from 'bun:test';

import { hexToBytes } from '../../../support/bytes/hex-bytes';

test('hexToBytes decodes valid 0x-prefixed even-length hex strings', () => {
  expect(Array.from(hexToBytes('0x'))).toEqual([]);
  expect(Array.from(hexToBytes('0x00ffab'))).toEqual([0x00, 0xff, 0xab]);
  expect(Array.from(hexToBytes('0xDEADBEEF'))).toEqual([0xde, 0xad, 0xbe, 0xef]);
});

test('hexToBytes throws HEX_BYTES_INVALID instead of crashing on Symbol, null-prototype, or throwing objects', () => {
  expect(() => hexToBytes(Symbol('bad') as unknown as string)).toThrow('HEX_BYTES_INVALID:');
  expect(() => hexToBytes(Object.create(null) as unknown as string)).toThrow('HEX_BYTES_INVALID:');
  expect(() =>
    hexToBytes({
      toString() {
        throw new Error('boom');
      },
    } as unknown as string),
  ).toThrow('HEX_BYTES_INVALID:');
});

test('hexToBytes rejects odd-length, missing-prefix, and non-hex strings with HEX_BYTES_INVALID', () => {
  expect(() => hexToBytes('0x1')).toThrow('HEX_BYTES_INVALID:');
  expect(() => hexToBytes('abcd')).toThrow('HEX_BYTES_INVALID:');
  expect(() => hexToBytes('0xzz')).toThrow('HEX_BYTES_INVALID:');
});
