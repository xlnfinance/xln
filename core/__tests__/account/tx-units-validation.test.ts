import { describe, expect, test } from 'bun:test';
import {
  asTokenDecimals,
  toHashlock,
  toHtlcSecret,
  toTokenAmount,
} from '../../account/tx/units';

const VALID_HEX32 = `0x${'a'.repeat(64)}`;

describe('account tx units runtime type guards and safe error formatting', () => {
  test('toHashlock and toHtlcSecret reject non-string objects with coercible toString()', () => {
    const spoofed = { toString: () => VALID_HEX32 };
    expect(() => toHashlock(spoofed as unknown as string)).toThrow('ACCOUNT_TX_HASHLOCK_INVALID:');
    expect(() => toHtlcSecret(spoofed as unknown as string)).toThrow('ACCOUNT_TX_HTLC_SECRET_INVALID:');
    expect(() => toHashlock([VALID_HEX32] as unknown as string)).toThrow('ACCOUNT_TX_HASHLOCK_INVALID:');
    expect(() => toHtlcSecret([VALID_HEX32] as unknown as string)).toThrow('ACCOUNT_TX_HTLC_SECRET_INVALID:');
    expect(toHashlock(VALID_HEX32)).toBe(VALID_HEX32);
    expect(toHtlcSecret(VALID_HEX32)).toBe(VALID_HEX32);
  });

  test('toTokenAmount throws ACCOUNT_TX_TOKEN_AMOUNT_INVALID instead of TypeError on null/undefined/null-proto/Symbol', () => {
    expect(() => toTokenAmount(null as unknown as bigint)).toThrow('ACCOUNT_TX_TOKEN_AMOUNT_INVALID:');
    expect(() => toTokenAmount(undefined as unknown as bigint)).toThrow('ACCOUNT_TX_TOKEN_AMOUNT_INVALID:');
    expect(() => toTokenAmount(Object.create(null) as unknown as bigint)).toThrow('ACCOUNT_TX_TOKEN_AMOUNT_INVALID:');
    expect(() => toTokenAmount(Symbol('amt') as unknown as bigint)).toThrow('ACCOUNT_TX_TOKEN_AMOUNT_INVALID:');
    expect(() => toTokenAmount(-1n)).toThrow('ACCOUNT_TX_TOKEN_AMOUNT_INVALID:-1');
    expect(toTokenAmount(0n)).toBe(0n);
    expect(toTokenAmount(100n)).toBe(100n);
  });

  test('toHashlock, toHtlcSecret, and asTokenDecimals safely format Symbol, null-prototype, and throwing inputs', () => {
    const nullProto = Object.create(null);
    const throwingObj = {
      toString() {
        throw new Error('boom');
      },
    };
    const sym = Symbol('bad');

    for (const bad of [nullProto, throwingObj, sym]) {
      expect(() => toHashlock(bad as unknown as string)).toThrow('ACCOUNT_TX_HASHLOCK_INVALID:');
      expect(() => toHtlcSecret(bad as unknown as string)).toThrow('ACCOUNT_TX_HTLC_SECRET_INVALID:');
      expect(() => asTokenDecimals(bad as unknown as number)).toThrow('TOKEN_DECIMALS_INVALID:');
    }
    expect(() => asTokenDecimals(Number.NaN)).toThrow('TOKEN_DECIMALS_INVALID:NaN');
    expect(() => asTokenDecimals(Number.POSITIVE_INFINITY)).toThrow('TOKEN_DECIMALS_INVALID:Infinity');
    expect(() => asTokenDecimals(-1)).toThrow('TOKEN_DECIMALS_INVALID:-1');
    expect(() => asTokenDecimals(256)).toThrow('TOKEN_DECIMALS_INVALID:256');
    expect(asTokenDecimals(18)).toBe(18);
  });
});
