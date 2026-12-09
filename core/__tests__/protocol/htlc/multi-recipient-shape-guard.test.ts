import { expect, test } from 'bun:test';

import {
  assertOpaqueHtlcCiphertext,
  HTLC_OPAQUE_CIPHERTEXT_VERSION,
} from '../../../protocol/htlc/multi-recipient';

test('assertOpaqueHtlcCiphertext rejects null-prototype, Symbol, and throwing version values with HTLC_OPAQUE_CIPHERTEXT_INVALID', () => {
  expect(() =>
    assertOpaqueHtlcCiphertext({ version: Object.create(null), ciphertext: 'abc' }),
  ).toThrow('HTLC_OPAQUE_CIPHERTEXT_INVALID:');

  expect(() =>
    assertOpaqueHtlcCiphertext({ version: Symbol('v'), ciphertext: 'abc' }),
  ).toThrow('HTLC_OPAQUE_CIPHERTEXT_INVALID:');

  expect(() =>
    assertOpaqueHtlcCiphertext({
      version: { toString() { throw new Error('boom'); } },
      ciphertext: 'abc',
    }),
  ).toThrow('HTLC_OPAQUE_CIPHERTEXT_INVALID:');
});

test('assertOpaqueHtlcCiphertext bounds oversized attacker-controlled key names and key counts in error messages', () => {
  const payload = Object.fromEntries([
    ['k'.repeat(70_000), 1],
    ...Array.from({ length: 30 }, (_, i) => [`extra${i}`, i]),
  ]);
  let msg = '';
  try {
    assertOpaqueHtlcCiphertext(payload);
  } catch (err) {
    msg = (err as Error).message;
  }
  expect(msg.startsWith('HTLC_OPAQUE_CIPHERTEXT_INVALID:')).toBe(true);
  expect(msg.length < 500).toBe(true);
});

test('assertOpaqueHtlcCiphertext accepts a canonically encoded opaque ciphertext of valid length', () => {
  const bytes = new Uint8Array(48);
  bytes[0] = 1;
  const ciphertext = Buffer.from(bytes).toString('base64');
  const result = assertOpaqueHtlcCiphertext({
    version: HTLC_OPAQUE_CIPHERTEXT_VERSION,
    ciphertext,
  });
  expect(result.version).toBe(HTLC_OPAQUE_CIPHERTEXT_VERSION);
  expect(result.ciphertext).toBe(ciphertext);
});
