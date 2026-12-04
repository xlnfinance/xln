import { describe, expect, test } from 'bun:test';

import {
  computePriceDeviationBps,
  formatSwapTokenAmount,
  formatSwapTokenAmountForInput,
  parseSwapDisplayPriceTicks,
  type SwapFormValidationInput,
  validateSwapForm,
} from '../../../frontend/src/lib/components/Entity/swap/swap-order-math';
import { getSwapLotScale, requantizeRemainingSwapAtPrice } from '../../../core/books/swap';

describe('swap order math', () => {
  test('formats token amounts for display and bounded inputs', () => {
    expect(formatSwapTokenAmount(1234500000n, 6)).toBe('1234.5');
    expect(formatSwapTokenAmount(1000000n, 6)).toBe('1');
    expect(formatSwapTokenAmountForInput(123456789n, 8)).toBe('1.234567');
    expect(formatSwapTokenAmountForInput(100000000n, 8)).toBe('1');
  });

  test('requantizes a six-decimal USDC budget with canonical runtime lot math', () => {
    const result = requantizeRemainingSwapAtPrice(1, 2, 100_000_000n, 25_005_000n);
    expect(getSwapLotScale(2)).toBe(1_000_000_000_000n);
    expect(result?.effectiveGive).toBeGreaterThan(0n);
    expect(result?.effectiveGive).toBeLessThanOrEqual(100_000_000n);
    expect(result?.effectiveWant).toBeGreaterThan(0n);
  });

  test('parses display price ticks with an explicit default for invalid values', () => {
    expect(parseSwapDisplayPriceTicks('1.2345', 999n)).toBe(12_345n);
    expect(parseSwapDisplayPriceTicks('0', 999n)).toBe(999n);
    expect(parseSwapDisplayPriceTicks('bad', 999n)).toBe(999n);
  });

  test('validates swap form constraints in deterministic order', () => {
    const valid: SwapFormValidationInput = {
      isLive: true,
      entityId: '0xalice',
      counterpartyId: '0xhub',
      accountIds: ['0xhub'],
      giveToken: 1,
      wantToken: 2,
      giveAmount: 100n,
      limitPriceTicks: 10_000n,
      wantAmount: 100n,
      wantTokenPresentInAccount: true,
      availableGiveCapacity: 1_000n,
      availableWantInCapacity: 1_000n,
      formattedAvailableGive: '1000 USDC',
      formattedAvailableWantIn: '1000 WETH',
      notionalUsd: 100,
      referencePriceTicks: 10_000n,
    };

    expect(computePriceDeviationBps(13_001n, 10_000n)).toBe(3_001n);
    expect(validateSwapForm(valid)).toBe('');
    expect(validateSwapForm({ ...valid, limitPriceTicks: 13_001n })).toBe('Price must stay within 30% of the current orderbook.');
    expect(validateSwapForm({ ...valid, notionalUsd: 9 })).toBe('Order value after rounding is $9.000000; minimum is $10. Increase the amount slightly.');
    expect(validateSwapForm({ ...valid, notionalUsd: 9.999 })).toContain('after rounding is $9.999000');
    expect(validateSwapForm({ ...valid, wantTokenPresentInAccount: false })).toBe('Inbound token is not active in this account. Add token capacity first.');
    expect(validateSwapForm({ ...valid, giveAmount: 2_000n })).toBe('Insufficient outbound capacity (1000 USDC).');
    expect(validateSwapForm({ ...valid, wantAmount: 2_000n })).toBe('Insufficient inbound capacity (1000 WETH).');
  });
});
