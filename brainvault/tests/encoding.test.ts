import { describe, expect, test } from 'bun:test';
import { bytesToHex, copyAndWipe, hexToBytes } from '../src/core/primitives/encoding';

describe('brainvault primitives/encoding', () => {
  test('hexToBytes decodes valid even-length hex and round-trips through bytesToHex', () => {
    const bytes = hexToBytes('000aFf10');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytesToHex(bytes)).toBe('000aff10');
    expect(hexToBytes('')).toEqual(new Uint8Array(0));
    expect(bytesToHex(new Uint8Array(0))).toBe('');
  });

  test('hexToBytes rejects non-string, coercible, Symbol, and null-prototype inputs', () => {
    const badInputs: unknown[] = [
      [],
      null,
      undefined,
      0,
      1234,
      true,
      Symbol('hex'),
      Object.create(null),
      { toString: () => 'dead', length: 4 },
      { toString() { throw new Error('boom'); } },
      '0xdead',
      'abc',
      'zz',
      ' ab ',
    ];
    for (const input of badInputs) {
      expect(() => hexToBytes(input as string)).toThrow('BRAINVAULT_HEX_INVALID');
    }
  });

  test('bytesToHex rejects non-Uint8Array inputs instead of coercing strings or arrays', () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      'abc',
      [0, 1, 2],
      [-1, 256, Number.NaN],
      new Int8Array([1, 2]),
      { length: 2, 0: 1, 1: 2 },
    ];
    for (const input of badInputs) {
      expect(() => bytesToHex(input as unknown as Uint8Array)).toThrow('BRAINVAULT_BYTES_INVALID');
    }
  });

  test('copyAndWipe copies and zeroizes Uint8Array and rejects non-Uint8Array inputs', () => {
    const secret = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const copy = copyAndWipe(secret);
    expect(bytesToHex(copy)).toBe('deadbeef');
    expect(bytesToHex(secret)).toBe('00000000');

    for (const input of [null, undefined, [1, 2], 'ab', new Int8Array([1])]) {
      expect(() => copyAndWipe(input as unknown as Uint8Array)).toThrow('BRAINVAULT_BYTES_INVALID');
    }
  });
});
