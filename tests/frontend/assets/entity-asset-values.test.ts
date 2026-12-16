import { describe, expect, test } from 'bun:test';

import type { FrontendXlnFunctions } from '../../../frontend/src/lib/stores/xlnStore';
import {
  buildAccountPortfolioData,
  buildAssetLedger,
  calculatePortfolioValueUsd,
  createEntityAssetValueFormatters,
  formatApproxUsd,
  formatCompactUsd,
  formatTokenAmount,
  formatTokenInputAmount,
  formatUsdExact,
  getAssetPriceUsd,
  getAssetValueUsd,
  getExternalTokenValueUsd,
  normalizeTokenPrecision,
  parsePositiveAssetAmount,
  parseTokenAmountInput,
} from '../../../frontend/src/lib/components/Entity/assets/entity-asset-values';

describe('entity asset value helpers', () => {
  test('normalizes token precision and formats token amounts', () => {
    expect(normalizeTokenPrecision(undefined)).toBe(4);
    expect(normalizeTokenPrecision(-1)).toBe(0);
    expect(normalizeTokenPrecision(99)).toBe(18);
    expect(formatTokenAmount(123456789n, 6, 4)).toBe('123.4567');
    expect(formatTokenAmount(-1200000n, 6, 4)).toBe('-1.2');
    expect(formatTokenAmount(1000000n, 6, 4)).toBe('1');
  });

  test('parses positive asset input and formats input values', () => {
    expect(() => parseTokenAmountInput('1.23456789', 6)).toThrow('TOKEN_AMOUNT_PRECISION_EXCEEDED');
    expect(parseTokenAmountInput('.5', 6)).toBe(500_000n);
    expect(formatTokenInputAmount(1_230_000n, 6)).toBe('1.23');
    expect(formatTokenInputAmount(0n, 6)).toBe('');
    expect(parsePositiveAssetAmount(' 1.5 ', { decimals: 6 }, 2_000_000n)).toBe(1_500_000n);
    expect(() => parsePositiveAssetAmount('', { decimals: 6 })).toThrow('Amount is required');
    expect(() => parsePositiveAssetAmount('abc', { decimals: 6 })).toThrow('Invalid amount format');
    expect(() => parsePositiveAssetAmount('0', { decimals: 6 })).toThrow('Amount must be greater than zero');
    expect(() => parsePositiveAssetAmount('3', { decimals: 6 }, 2_000_000n)).toThrow('Amount exceeds available balance');
  });

  test('formats compact and exact USD labels', () => {
    expect(formatCompactUsd(1234.56, true)).toBe('$1.23K');
    expect(formatCompactUsd(1234.56, false)).toBe('$1,234.56');
    expect(formatApproxUsd(12, true)).toBe('~$12.00');
    expect(formatUsdExact(12)).toBe('$12.00');
  });

  test('computes reserve and external asset values', () => {
    expect(getAssetPriceUsd('USDC')).toBe(1);
    expect(getAssetValueUsd(2_500_000n, { symbol: 'USDC', decimals: 6 })).toBe(2.5);
    expect(getExternalTokenValueUsd({ symbol: 'USDT', decimals: 6, balance: 3_000_000n })).toBe(3);
    expect(calculatePortfolioValueUsd(new Map([[1, 2_000_000n]]), () => ({ symbol: 'USDC', decimals: 6 }))).toBe(2);
  });

  test('builds entity asset value formatter bundles from settings and token metadata', () => {
    const helpers = createEntityAssetValueFormatters({
      getTokenInfo: (tokenId) => tokenId === 1 ? { symbol: 'USDC', decimals: 6 } : { symbol: 'WETH', decimals: 18 },
      tokenPrecision: 2,
      compactNumbers: true,
    });

    expect(helpers.formatAmount(1_234_567n, 6)).toBe('1.23');
    expect(helpers.formatCompact(12_345)).toBe('$12.35K');
    expect(helpers.formatApproxUsd(5)).toBe('~$5.00');
    expect(helpers.formatUsdExact(5)).toBe('$5.00');
    expect(helpers.getAssetPrice('USDC')).toBe(1);
    expect(helpers.getAssetValue(1, 2_500_000n)).toBe(2.5);
    expect(helpers.getAssetValue(1, -2_500_000n)).toBe(-2.5);
    expect(helpers.getExternalValue({ symbol: 'USDC', decimals: 6, balance: 3_000_000n })).toBe(3);
    expect(helpers.calculatePortfolioValue(new Map([[1, 4_000_000n]]))).toBe(4);
  });

  test('builds account portfolio totals from derived deltas', () => {
    const accounts = new Map<string, import('../../../core/types/account').AccountReplica>([
      ['0xbb', { status: 'active', state: { deltas: new Map([[1, Symbol('delta')]]) } } as import('../../../core/types/account').AccountReplica],
    ]);
    const deriveDelta = (() => ({
      outCapacity: 5_000_000n,
      inCapacity: 2_000_000n,
      outCollateral: 3_000_000n,
      outOwnCredit: 1_000_000n,
      outPeerCredit: 2_000_000n,
      inOwnCredit: 1_000_000n,
    })) as FrontendXlnFunctions['deriveDelta'];

    expect(buildAccountPortfolioData({
      accounts,
      localEntityId: '0xaa',
      deriveDelta,
      getTokenInfo: () => ({ symbol: 'USDC', decimals: 6 }),
    })).toEqual({
      available: 4,
      hasOpenDispute: false,
      disputed: 0,
      awaitingRepayment: 0,
      outbound: 5,
      inbound: 2,
      outCollateral: 3,
      outOurCredit: 1,
      count: 1,
      total: 4,
    });
  });

  test('only outgoing debt reduces net worth while incoming debt awaits repayment', () => {
    const portfolio = buildAccountPortfolioData({
      accounts: new Map(),
      localEntityId: '0xaa',
      debtTotals: {
        incoming: new Map([[1, 50_000_000n]]),
        outgoing: new Map([[3, 7_000_000n]]),
      },
      deriveDelta: undefined,
      getTokenInfo: tokenId => ({ symbol: tokenId === 1 ? 'USDC' : 'USDT', decimals: 6 }),
    });
    expect(portfolio).toMatchObject({
      total: -7, awaitingRepayment: 50, available: 0, disputed: 0, outbound: 0, inbound: 0,
    });
  });

  test('keeps one native ETH ledger row when the external snapshot uses token id zero', () => {
    const result = buildAssetLedger({
      externalTokens: [{
        symbol: 'ETH',
        address: '0x0000000000000000000000000000000000000000',
        balance: 10n,
        decimals: 18,
        tokenId: 0,
      }],
      reserves: new Map(),
      accountBalances: new Map(),
      getExternalValue: () => 0,
      getAssetValue: () => 0,
      resolveReserveTokenMeta: () => ({ symbol: 'UNKNOWN', decimals: 18 }),
      compareSymbols: (left, right) => left.localeCompare(right),
    });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      symbol: 'ETH',
      isNative: true,
      externalBalance: 10n,
    });
  });
});
