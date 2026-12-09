import { describe, expect, test } from 'bun:test';

import { decodeBase64Bytes, encodeBase64Bytes } from '../../../protocol/serialization/base64';

describe('canonical protocol Base64', () => {
  test('round-trips protocol bytes with one padded spelling', () => {
    const bytes = Uint8Array.from([0, 1, 2, 127, 128, 255]);
    const encoded = encodeBase64Bytes(bytes);

    expect(encoded).toBe('AAECf4D/');
    expect(decodeBase64Bytes(encoded)).toEqual(bytes);
  });

  test('rejects permissive decoder spellings at the trust boundary', () => {
    for (const malformed of ['A', 'AA=', 'AA===', 'AA-_', ' AA==', 'AA==\n', 'AB==', 'AF==', 'AAB=', 'AAC=']) {
      expect(() => decodeBase64Bytes(malformed)).toThrow('PROTOCOL_BASE64_INVALID');
    }
  });

  test('rejects non-canonical padding bits in the browser fallback path (without Buffer)', () => {
    const originalBuffer = globalThis.Buffer;
    try {
      (globalThis as { Buffer?: typeof Buffer }).Buffer = undefined;
      expect(encodeBase64Bytes(Uint8Array.from([0]))).toBe('AA==');
      expect(decodeBase64Bytes('AA==')).toEqual(Uint8Array.from([0]));
      expect(decodeBase64Bytes('AAA=')).toEqual(Uint8Array.from([0, 0]));
      for (const nonCanonical of ['AB==', 'AZ==', 'AAB=', 'AAD=']) {
        expect(() => decodeBase64Bytes(nonCanonical)).toThrow('PROTOCOL_BASE64_INVALID');
      }
    } finally {
      globalThis.Buffer = originalBuffer;
    }
  });

  test('rejects non-string inputs in decodeBase64Bytes without throwing TypeError', () => {
    const invalidInputs: unknown[] = [
      null,
      undefined,
      1234,
      ['A', 'A', 'A', 'A'],
      { length: 4, toString: () => 'AAAA' },
      Symbol('b64'),
      Object.create(null),
    ];
    for (const input of invalidInputs) {
      expect(() => decodeBase64Bytes(input as string, 'CUSTOM_B64_ERR')).toThrow('CUSTOM_B64_ERR');
    }
  });

  test('rejects non-Uint8Array inputs in encodeBase64Bytes', () => {
    for (const invalid of ['hello', [1, 2, 3], null, undefined, new ArrayBuffer(4)]) {
      expect(() => encodeBase64Bytes(invalid as Uint8Array)).toThrow('PROTOCOL_BASE64_BYTES_INVALID');
    }
  });
});
