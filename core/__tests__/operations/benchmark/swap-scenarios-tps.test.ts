import { expect, test } from 'bun:test';

import { runSwapScenarioBenchmark } from '../../../scripts/operations/benchmark/bench-swap-scenarios-tps';

test('swap scenario rates count complete iterations independently of fills, cancels and rejects', async () => {
  const swaps = 11;
  const result = await runSwapScenarioBenchmark({ swaps, warmup: 2, minTps: 1, levels: 3 });
  expect(result.rateUnit).toBe('scenario_iterations_per_second');
  expect(result.aggregateOperations).toBe((result.scenarios.length + 1) * swaps);
  expect(result.scenarios.every(scenario => scenario.operations === swaps && scenario.activeOrders === 0)).toBe(true);
  const byName = (name: string) => result.scenarios.find(scenario => scenario.name === `orderbook.${name}`);
  expect(byName('ask_fill')?.bookFills).toBe(swaps);
  expect(byName('bid_fill')?.bookFills).toBe(swaps);
  expect(byName('resting_ask_cancel')).toMatchObject({ bookFills: 0, cancels: swaps });
  expect(byName('resting_bid_cancel')).toMatchObject({ bookFills: 0, cancels: swaps });
  expect(byName('self_trade_cancel_taker')).toMatchObject({ bookFills: 0, rejects: swaps, cancels: swaps });
  expect(byName('routed_three_hop_roundtrip')).toMatchObject({ bookFills: swaps * 6, operations: swaps });
});
