import { describe, expect, test } from 'bun:test';
import {
  crossJurisdictionBookQtyLots,
  crossJurisdictionExecutableQtyLotsForDimensions,
} from '../../../books/swap/cross-j/quantity';

describe('cross-j swap quantity guards', () => {
  test('computes exact conservative executable lots for valid inputs', () => {
    // 18-decimal base, 6-decimal quote, price = 1.0000 (10_000 ticks)
    const lots = crossJurisdictionExecutableQtyLotsForDimensions(
      18,
      6,
      5_000_000_000_000_000_000n,
      3_000_000n,
      10_000n,
    );
    expect(lots).toBe(3_000_000n);
  });

  test('returns 0n for zero or negative bigint amounts/price without throwing', () => {
    expect(crossJurisdictionExecutableQtyLotsForDimensions(18, 6, 0n, 100n, 10_000n)).toBe(0n);
    expect(crossJurisdictionExecutableQtyLotsForDimensions(18, 6, 100n, 0n, 10_000n)).toBe(0n);
    expect(crossJurisdictionExecutableQtyLotsForDimensions(18, 6, 100n, 100n, 0n)).toBe(0n);
    expect(crossJurisdictionExecutableQtyLotsForDimensions(18, 6, 100n, 100n, -1n)).toBe(0n);
  });

  test('rejects negative, fractional, NaN, and >255 quoteDecimals/baseDecimals before exponentiation', () => {
    for (const badDec of [-1, 1.5, Number.NaN, 256, 1_000_000]) {
      expect(() =>
        crossJurisdictionExecutableQtyLotsForDimensions(18, badDec, 10n ** 18n, 10n ** 6n, 10_000n),
      ).toThrow(/CROSS_J_SWAP_QUOTE_DECIMALS_INVALID/);
      expect(() =>
        crossJurisdictionExecutableQtyLotsForDimensions(badDec, 6, 10n ** 18n, 10n ** 6n, 10_000n),
      ).toThrow(/CROSS_J_SWAP_BASE_DECIMALS_INVALID/);
    }
  });

  test('rejects non-bigint amounts and priceTicks including null, NaN, Symbol, and null-proto', () => {
    for (const badVal of [null, undefined, 100, Number.NaN, '100', Symbol('x'), Object.create(null)]) {
      expect(() =>
        crossJurisdictionExecutableQtyLotsForDimensions(18, 6, badVal as any, 100n, 10_000n),
      ).toThrow(/CROSS_J_SWAP_BASE_AMOUNT_INVALID/);
      expect(() =>
        crossJurisdictionExecutableQtyLotsForDimensions(18, 6, 100n, badVal as any, 10_000n),
      ).toThrow(/CROSS_J_SWAP_QUOTE_AMOUNT_INVALID/);
      expect(() =>
        crossJurisdictionExecutableQtyLotsForDimensions(18, 6, 100n, 100n, badVal as any),
      ).toThrow(/CROSS_J_SWAP_PRICE_TICKS_INVALID/);
      expect(() =>
        crossJurisdictionBookQtyLots(0, badVal as any),
      ).toThrow(/CROSS_J_SWAP_BASE_AMOUNT_INVALID/);
    }
  });
});
