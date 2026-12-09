import { describe, expect, test } from 'bun:test';

import { toHashlock, toHtlcSecret, toTokenAmount } from '../../../account/tx/units';

describe('account tx boundary unit constructors', () => {
  test('toTokenAmount throws ACCOUNT_TX_TOKEN_AMOUNT_INVALID on null, undefined, negative, and non-bigint inputs', () => {
    for (const bad of [null, undefined, -1n, 10, '10', Object.create(null)]) {
      expect(() => toTokenAmount(bad as unknown as bigint)).toThrow('ACCOUNT_TX_TOKEN_AMOUNT_INVALID:');
    }
    expect(toTokenAmount(0n)).toBe(0n);
    expect(toTokenAmount(42n)).toBe(42n);
  });

  test('toHashlock and toHtlcSecret reject non-string objects with custom toString()', () => {
    const spoofed = { toString: () => '0x' + 'ab'.repeat(32) };
    expect(() => toHashlock(spoofed as unknown as string)).toThrow('ACCOUNT_TX_HASHLOCK_INVALID:');
    expect(() => toHtlcSecret(spoofed as unknown as string)).toThrow('ACCOUNT_TX_HTLC_SECRET_INVALID:');
    expect(() => toHashlock(Object.create(null) as unknown as string)).toThrow('ACCOUNT_TX_HASHLOCK_INVALID:');
    const valid = '0x' + 'ab'.repeat(32);
    expect(toHashlock(valid)).toBe(valid);
    expect(toHtlcSecret(valid)).toBe(valid);
  });
});
