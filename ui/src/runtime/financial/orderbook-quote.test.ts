import { asTokenDecimals } from '@xln/core/account/tx/units';
import { prepareSwapOrderForDimensions, requantizeRemainingSwapAtPriceForDimensions } from '@xln/core/books/swap/types';
import { expect, test } from 'bun:test';
import { formatSwapFeePreview, quoteAtBestLevel, smallestGiveAtPrice, swapMinimumError, swapPriceBandError } from './orderbook-quote';
import type { BookView } from './orderbook';

test('the ticket shows the signed fee cap and minimum down to one raw unit', () => {
  expect(formatSwapFeePreview(10_001n, 1, asTokenDecimals(6))).toEqual({
    bps: 1, maxFee: '0.000001', minNetReceive: '0.01',
  });
  expect(formatSwapFeePreview(9_999n, 1, asTokenDecimals(18))).toEqual({
    bps: 1, maxFee: '0', minNetReceive: '0.000000000000009999',
  });
  expect(() => formatSwapFeePreview(10_000n, 10_000, asTokenDecimals(6))).toThrow('SWAP_NET_AUTH_MAX_FEE_INVALID');
});

const level = {
  size: 2n * 10n ** 18n,
  priceTicks: 25_000_000n,
  total: 2n * 10n ** 18n,
  orders: 1,
  ownerIds: [],
  sourceHubEntityIds: [],
  own: false,
};
const usdc = { decimals: asTokenDecimals(6), symbol: 'USDC' };
const book: BookView = {
  baseTokenId: 2,
  quoteTokenId: 1,
  minTradeSize: 10_000_000n,
  pairId: '1/2',
  asks: [level],
  bids: [level],
  spreadTicks: 0n,
  lastTradeTicks: null,
  status: 'live',
  source: 'relay',
  updatedAt: 1,
  error: null,
};
test('best-level quote preserves USDC and WETH raw units in both directions', () => {
  expect(quoteAtBestLevel(book, 1, 2, 25_000_000n, 18, 6)).toEqual({
    want: 10_000_000_000_000_000n,
    availableGive: 5_000_000_000n,
  });
  expect(quoteAtBestLevel(book, 2, 1, 10_000_000_000_000_001n, 18, 6)).toEqual({
    want: 25_000_000n,
    availableGive: 2_000_000_000_000_000_000n,
  });
});
test('an empty, zero-valued or mismatched market never produces a payable quote', () => {
  expect(quoteAtBestLevel({ ...book, asks: [] }, 1, 2, 1n, 18, 6)).toBeNull();
  expect(quoteAtBestLevel({ ...book, asks: [{ ...level, size: 1n }] }, 1, 2, 1n, 18, 6)).toBeNull();
  expect(quoteAtBestLevel(book, 1, 3, 1n, 18, 6)).toBeNull();
  expect(quoteAtBestLevel(book, 1, 2, 0n, 18, 6)).toBeNull();
});

test('minimum checks the rounded quote amount on either side and fails closed without policy', () => {
  const roundedBuy = { effectiveGive: 9_996_999n, effectiveWant: 3_998_000_000_000_000n };
  const message = 'Your order rounds down to 9.996999 USDC, below the market minimum of 10 USDC.';
  expect(swapMinimumError(book, 1, roundedBuy, usdc)).toBe(message);
  expect(
    swapMinimumError(book, 2, { effectiveGive: roundedBuy.effectiveWant, effectiveWant: roundedBuy.effectiveGive }, usdc),
  ).toBe(message);
  expect(swapMinimumError(book, 1, { ...roundedBuy, effectiveGive: 10_000_000n }, usdc)).toBeNull();
  expect(swapMinimumError({ ...book, minTradeSize: null }, 1, roundedBuy, usdc)).toBe('Waiting for the market minimum.');
  expect(swapMinimumError({ ...book, minTradeSize: 0n }, 1, roundedBuy, usdc)).toBeNull();
  expect(
    swapMinimumError({ ...book, minTradeSize: 1n }, 1, { effectiveGive: 0n, effectiveWant: 0n }, { decimals: asTokenDecimals(18), symbol: 'ETH' }),
  ).toBe('Your order rounds down to 0 ETH, below the market minimum of 0.000000000000000001 ETH.');
});

test('price band uses the canonical midpoint and accepts exact boundaries, not one tick outside', () => {
  const wide = {
    ...book,
    bids: [{ ...level, priceTicks: 20_000_000n }],
    asks: [{ ...level, priceTicks: 30_000_000n }],
  };
  const rejected = 'Price must stay within 30% of the current orderbook.';
  expect(swapPriceBandError(wide, 17_500_000n)).toBeNull();
  expect(swapPriceBandError(wide, 32_500_000n)).toBeNull();
  expect(swapPriceBandError(wide, 17_499_999n)).toBe(rejected);
  expect(swapPriceBandError(wide, 32_500_001n)).toBe(rejected);
  expect(swapPriceBandError(wide, 25_000_000n)).toBeNull();
});

test('single-sided books use their available side; an empty remote book cannot invent Entity policy', () => {
  const askOnly = { ...book, bids: [] };
  const bidOnly = { ...book, asks: [] };
  for (const single of [askOnly, bidOnly]) {
    expect(swapPriceBandError(single, 17_500_000n)).toBeNull();
    expect(swapPriceBandError(single, 32_500_000n)).toBeNull();
    expect(swapPriceBandError(single, 17_499_999n)).toBe('Price must stay within 30% of the current orderbook.');
    expect(swapPriceBandError(single, 32_500_001n)).toBe('Price must stay within 30% of the current orderbook.');
  }
  expect(swapPriceBandError({ bids: [], asks: [] }, 1n)).toBeNull();
});

test('cross-J identical token IDs (USDC<->USDC) use explicit crossSourceIsBase direction', () => {
  const crossUsdcBook: BookView = {
    ...book,
    baseTokenId: 2,
    quoteTokenId: 2,
    minTradeSize: 10_000_000n,
    asks: [{ ...level, size: 5_000_000n, priceTicks: 10_100n, total: 5_000_000n }],
    bids: [{ ...level, size: 5_000_000n, priceTicks: 9_900n, total: 5_000_000n }],
  };
  // sourceIsBase = false -> giving quote (USDC on target/quote side) against ask (1.01) buys base.
  const buyQuote = quoteAtBestLevel(crossUsdcBook, 2, 2, 1_010_000n, 6, 6, false);
  expect(buyQuote).toEqual({ want: 1_000_000n, availableGive: 5_050_000n });
  // sourceIsBase = true -> selling base against bid (0.99) receives quote.
  const sellQuote = quoteAtBestLevel(crossUsdcBook, 2, 2, 1_000_000n, 6, 6, true);
  expect(sellQuote).toEqual({ want: 990_000n, availableGive: 5_000_000n });

  expect(
    swapMinimumError(crossUsdcBook, 2, { effectiveGive: 5_000_000n, effectiveWant: 15_000_000n }, usdc, false),
  ).toBe('Your order rounds down to 5 USDC, below the market minimum of 10 USDC.');
  expect(
    swapMinimumError(crossUsdcBook, 2, { effectiveGive: 5_000_000n, effectiveWant: 15_000_000n }, usdc, true),
  ).toBeNull();
});

test('the smallest order at a price is one exact lot, and one unit less is none', () => {
  const buy = { giveTokenDecimals: 6, wantTokenDecimals: 18, side: 0 as const };
  const price = 25_000_001n;
  const smallest = smallestGiveAtPrice(price, buy);
  expect(requantizeRemainingSwapAtPriceForDimensions(1, 2, smallest, price, buy)?.effectiveGive).toBe(smallest);
  expect(requantizeRemainingSwapAtPriceForDimensions(1, 2, smallest - 1n, price, buy)).toBeNull();
});

test('the minimum at 2500.5 clears the hub threshold on both sides, one raw unit less fails', () => {
  const price = 25_005_000n;
  for (const [give, want, dimensions, expected] of [
    [1, 2, { giveTokenDecimals: 6, wantTokenDecimals: 18, side: 0 }, 10_002_000n],
    [2, 1, { giveTokenDecimals: 18, wantTokenDecimals: 6, side: 1 }, 4_000_000_000_000_000n],
  ] as const) {
    const minimum = smallestGiveAtPrice(price, dimensions, 10_000_000n);
    expect(minimum).toBe(expected);
    expect(smallestGiveAtPrice(price, dimensions, 10_002_000n)).toBe(minimum);
    const prepare = (amount: bigint) => {
      const atLimit = requantizeRemainingSwapAtPriceForDimensions(give, want, amount, price, dimensions)!;
      return prepareSwapOrderForDimensions(give, want, atLimit.effectiveGive, atLimit.effectiveWant, dimensions)!;
    };
    const exact = prepare(minimum);
    expect(exact.effectiveGive).toBe(minimum);
    expect(swapMinimumError(book, give, exact, usdc)).toBeNull();
    const below = prepare(minimum - 1n);
    expect(below.quantizedQuoteAmount).toBe(9_996_999n);
    expect(swapMinimumError(book, give, below, usdc)).toContain('below the market minimum');
  }
});
