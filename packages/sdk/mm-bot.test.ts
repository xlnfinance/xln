import { describe, expect, test } from 'bun:test';

import { computeTwoSidedQuote, PRICE_TICK_SCALE, type MmQuotePolicy } from './mm-bot';

const validPolicy = (): MmQuotePolicy => ({
  midPriceTicks: PRICE_TICK_SCALE,
  halfSpreadBps: 25n,
  maxSkewBps: 50n,
  inventoryMinor: 0n,
  maxInventoryMinor: 1_000n,
  quoteSizeMinor: 100n,
});

describe('sdk/mm-bot runtime guards', () => {
  test('computes deterministic bid/ask quote for valid policy', () => {
    const q = computeTwoSidedQuote(validPolicy());
    expect(q.bidPriceTicks).toBeLessThan(PRICE_TICK_SCALE);
    expect(q.askPriceTicks).toBeGreaterThan(PRICE_TICK_SCALE);
    expect(q.bidSizeMinor).toBe(100n);
    expect(q.askSizeMinor).toBe(100n);
  });

  test('fails closed with structured error codes on null policy or non-bigint fields', () => {
    expect(() => computeTwoSidedQuote(null as unknown as MmQuotePolicy)).toThrow('XLN_MM_POLICY_INVALID');
    expect(() => computeTwoSidedQuote({ ...validPolicy(), midPriceTicks: undefined as unknown as bigint })).toThrow('XLN_MM_MID_PRICE_INVALID:');
    expect(() => computeTwoSidedQuote({ ...validPolicy(), halfSpreadBps: Number.NaN as unknown as bigint })).toThrow('XLN_MM_HALF_SPREAD_INVALID:');
    expect(() => computeTwoSidedQuote({ ...validPolicy(), maxSkewBps: null as unknown as bigint })).toThrow('XLN_MM_MAX_SKEW_INVALID:');
    expect(() => computeTwoSidedQuote({ ...validPolicy(), inventoryMinor: '10' as unknown as bigint })).toThrow('XLN_MM_INVENTORY_INVALID:');
  });
});
