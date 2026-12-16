import { expect, test } from 'bun:test';

import { runSwapOrderbookBenchmark } from '../../../scripts/operations/benchmark/bench-swap-orderbook-tps';

test('orderbook TPS benchmark labels matcher overlay batching without claiming Account settlement', () => {
  const result = runSwapOrderbookBenchmark({
    swaps: 20,
    warmup: 0,
    minTps: 1,
    levels: 4,
    bookCommandsPerOverlay: 10,
  });
  expect(result.trades).toBe(20);
  expect(result.bookCommandsPerOverlay).toBe(10);
  expect('accountsPerEntityFrame' in result).toBe(false);
  expect('commandsPerEntityFrame' in result).toBe(false);
});

test('the exact-quote 2/1 ladder matches the Rust orderbook sweep', () => {
  const result = runSwapOrderbookBenchmark({
    swaps: 1000, warmup: 0, minTps: 1, levels: 32, bookCommandsPerOverlay: 160,
  });
  expect(result.tradeQtySum).toBe('1000');
  expect(result.activeOrders).toBe(0);
  expect(result.bookRoot).toBe('0xc9bcfbea512b2cf6bef746573f631fb5c1b876a01f3f927065dc6a98b1319fe0');
});
