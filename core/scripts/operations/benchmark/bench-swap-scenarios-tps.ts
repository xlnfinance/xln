import {
  applyCommand,
  commitBookOverlay,
  computeBookHash,
  createBook,
  getBestAsk,
  getBestBid,
  type BookEvent,
  type BookState,
  type Side,
} from '../../../books/swap';
import { getPerfMs } from '../../../support/time';
import { runSwapRuntimeBenchmark } from './bench-swap-runtime-tps';

type Cli = {
  swaps: number;
  warmup: number;
  minTps: number;
  levels: number;
};

type ScenarioResult = {
  name: string;
  operations: number;
  elapsedMs: number;
  tps: number;
  passed: boolean;
  bookFills: number;
  rejects: number;
  cancels: number;
  activeOrders: number;
  bookHash: string;
};

type ScenarioBenchmarkResult = {
  benchmark: 'swap-scenarios';
  rateUnit: 'scenario_iterations_per_second';
  swaps: number;
  minTps: number;
  passed: boolean;
  aggregateOperations: number;
  aggregateElapsedMs: number;
  aggregateTps: number;
  scenarios: ScenarioResult[];
  runtime: Awaited<ReturnType<typeof runSwapRuntimeBenchmark>>;
};

const BASE_PRICE = 25_000_000n;

const argValue = (args: string[], name: string, defaultValue: string): string => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? defaultValue : defaultValue;
};

const positiveInt = (args: string[], name: string, defaultValue: number): number => {
  const value = Number.parseInt(argValue(args, name, String(defaultValue)), 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`INVALID_ARG:${name}`);
  return value;
};

const nonNegativeInt = (args: string[], name: string, defaultValue: number): number => {
  const value = Number.parseInt(argValue(args, name, String(defaultValue)), 10);
  if (!Number.isFinite(value) || value < 0) throw new Error(`INVALID_ARG:${name}`);
  return value;
};

const parseCli = (args: string[]): Cli => ({
  swaps: positiveInt(args, '--swaps', 25_000),
  warmup: nonNegativeInt(args, '--warmup', 2_500),
  minTps: positiveInt(args, '--min-tps', 10_000),
  levels: positiveInt(args, '--levels', 32),
});

const makeBook = (maxOrders: number): BookState =>
  createBook({
    bucketWidthTicks: 100n,
    maxOrders: Math.max(1, maxOrders + 16),
    stpPolicy: 1,
  });

// applyCommand always forks. Publish the result before the next command
// so locator lookups do not traverse the full chain of past commands.
const applyBookCommand = (book: BookState, command: Parameters<typeof applyCommand>[1]) => {
  const { state, events } = applyCommand(book, command);
  return { state: commitBookOverlay(state), events };
};

const requireEvent = (events: readonly BookEvent[], type: BookEvent['type'], context: string): void => {
  if (events.some((event) => event.type === type)) return;
  throw new Error(`${context}:missing_${type}`);
};

const priceFor = (side: Side, index: number, levels: number): bigint =>
  side === 1
    ? BASE_PRICE + BigInt(index % levels)
    : BASE_PRICE - BigInt(index % levels);

const seedSide = (count: number, side: Side, levels: number): BookState => {
  let book = makeBook(count);
  for (let index = 0; index < count; index += 1) {
    const result = applyBookCommand(book, {
      kind: 0,
      ownerId: `maker-${side}-${index % 4096}`,
      orderId: `${side === 1 ? 'ask' : 'bid'}-${index}`,
      side,
      tif: 0,
      postOnly: false,
      priceTicks: priceFor(side, index, levels),
      qtyLots: 1n,
    });
    book = result.state;
    if (result.events.some((event) => event.type === 'REJECT')) {
      throw new Error(`SEED_REJECT:${side}:${index}:${JSON.stringify(result.events)}`);
    }
  }
  return book;
};

// One operation is a whole scenario iteration. A placement and its cancel
// count once, as does a forward-and-reverse route spanning six books.
const finishScenario = (
  name: string,
  books: readonly { book: BookState; name?: string }[],
  operations: number,
  elapsedMs: number,
  minTps: number,
  stats: { fillsPerBook: number; rejects?: number; cancels?: number },
): ScenarioResult => {
  for (const { book, name: leg } of books) {
    if (book.orders.size || getBestAsk(book) !== null || getBestBid(book) !== null) {
      throw new Error(`SCENARIO_BOOK_NOT_DRAINED:${leg ?? name}:${book.orders.size}`);
    }
    if (book.tradeCount !== stats.fillsPerBook || book.tradeQtySum !== BigInt(stats.fillsPerBook)) {
      throw new Error(`SCENARIO_FILL_MISMATCH:${leg ?? name}:${book.tradeCount}/${stats.fillsPerBook}`);
    }
  }
  const tps = operations / Math.max(elapsedMs / 1000, 0.001);
  return {
    name,
    operations,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    tps: Number(tps.toFixed(2)),
    passed: tps >= minTps,
    bookFills: books.reduce((sum, { book }) => sum + book.tradeCount, 0),
    rejects: stats.rejects ?? 0,
    cancels: stats.cancels ?? 0,
    activeOrders: books.reduce((sum, { book }) => sum + book.orders.size, 0),
    bookHash: books.map(({ book, name: leg }) => (leg ? `${leg}:` : '') + computeBookHash(book)).join('|'),
  };
};

const runFillScenario = (swaps: number, side: Side, levels: number, minTps: number): ScenarioResult => {
  let book = seedSide(swaps, side, levels);
  const label = side === 1 ? 'ask' : 'bid';
  const startedAt = getPerfMs();
  for (let index = 0; index < swaps; index += 1) {
    const result = applyBookCommand(book, {
      kind: 0,
      ownerId: `${side === 1 ? 'buyer' : 'seller'}-${index % 4096}`,
      orderId: `${side === 1 ? 'buy-ask' : 'sell-bid'}-${index}`,
      side: side === 1 ? 0 : 1,
      tif: 1,
      postOnly: false,
      priceTicks: side === 1 ? BASE_PRICE + BigInt(levels) : BASE_PRICE - BigInt(levels),
      qtyLots: 1n,
    });
    requireEvent(result.events, 'TRADE', `FILL_${label}:${index}`);
    book = result.state;
  }
  return finishScenario(`orderbook.${label}_fill`, [{ book }], swaps, getPerfMs() - startedAt, minTps, { fillsPerBook: swaps });
};

const runRestingCancelScenario = (swaps: number, side: Side, levels: number, minTps: number): ScenarioResult => {
  let book = makeBook(1);
  let cancels = 0;
  const label = side === 1 ? 'ask' : 'bid';
  const startedAt = getPerfMs();
  for (let index = 0; index < swaps; index += 1) {
    const ownerId = `rest-${label}-${index % 4096}`;
    const orderId = `rest-${label}-${index}`;
    const placed = applyBookCommand(book, {
      kind: 0,
      ownerId,
      orderId,
      side,
      tif: 0,
      postOnly: true,
      priceTicks: priceFor(side, index, levels),
      qtyLots: 1n,
    });
    requireEvent(placed.events, 'ACK', `REST_${label.toUpperCase()}_PLACE:${index}`);
    book = placed.state;
    const canceled = applyBookCommand(book, { kind: 1, ownerId, orderId });
    requireEvent(canceled.events, 'CANCELED', `REST_${label.toUpperCase()}_CANCEL:${index}`);
    book = canceled.state;
    cancels += 1;
  }
  return finishScenario(`orderbook.resting_${label}_cancel`, [{ book }], swaps, getPerfMs() - startedAt, minTps, {
    fillsPerBook: 0, cancels,
  });
};

const runSelfTradeScenario = (swaps: number, levels: number, minTps: number): ScenarioResult => {
  let book = makeBook(1);
  let rejects = 0;
  let cancels = 0;
  const startedAt = getPerfMs();
  for (let index = 0; index < swaps; index += 1) {
    const ownerId = `self-${index % 4096}`;
    const makerOrderId = `self-ask-${index}`;
    const placed = applyBookCommand(book, {
      kind: 0,
      ownerId,
      orderId: makerOrderId,
      side: 1,
      tif: 0,
      postOnly: true,
      priceTicks: BASE_PRICE + BigInt(index % levels),
      qtyLots: 1n,
    });
    requireEvent(placed.events, 'ACK', `STP_PLACE:${index}`);
    book = placed.state;
    const rejected = applyBookCommand(book, {
      kind: 0,
      ownerId,
      orderId: `self-buy-${index}`,
      side: 0,
      tif: 1,
      postOnly: false,
      priceTicks: BASE_PRICE + BigInt(levels),
      qtyLots: 1n,
    });
    requireEvent(rejected.events, 'REJECT', `STP_TAKER:${index}`);
    if (!rejected.events.some((event) => event.type === 'REJECT' && /STP/i.test(event.reason))) {
      throw new Error(`STP_REJECT_REASON_MISMATCH:${index}:${JSON.stringify(rejected.events)}`);
    }
    book = rejected.state;
    rejects += 1;
    const canceled = applyBookCommand(book, { kind: 1, ownerId, orderId: makerOrderId });
    requireEvent(canceled.events, 'CANCELED', `STP_CANCEL_MAKER:${index}`);
    book = canceled.state;
    cancels += 1;
  }
  return finishScenario('orderbook.self_trade_cancel_taker', [{ book }], swaps, getPerfMs() - startedAt, minTps, {
    fillsPerBook: 0, rejects, cancels,
  });
};

const runRoutedThreeHopScenario = (swaps: number, levels: number, minTps: number): ScenarioResult => {
  const routeBooks = [
    { name: 'forward.source_local', seededSide: 1 as Side, takerSide: 0 as Side, limitTicks: BASE_PRICE + BigInt(levels) },
    { name: 'forward.bridge_cross', seededSide: 1 as Side, takerSide: 0 as Side, limitTicks: BASE_PRICE + BigInt(levels) },
    { name: 'forward.target_local', seededSide: 1 as Side, takerSide: 0 as Side, limitTicks: BASE_PRICE + BigInt(levels) },
    { name: 'reverse.target_local', seededSide: 0 as Side, takerSide: 1 as Side, limitTicks: BASE_PRICE - BigInt(levels) },
    { name: 'reverse.bridge_cross', seededSide: 0 as Side, takerSide: 1 as Side, limitTicks: BASE_PRICE - BigInt(levels) },
    { name: 'reverse.source_local', seededSide: 0 as Side, takerSide: 1 as Side, limitTicks: BASE_PRICE - BigInt(levels) },
  ].map((entry) => ({
    ...entry,
    book: seedSide(swaps, entry.seededSide, levels),
  }));

  const startedAt = getPerfMs();
  for (let index = 0; index < swaps; index += 1) {
    for (const routeBook of routeBooks) {
      const result = applyBookCommand(routeBook.book, {
        kind: 0,
        ownerId: `route-${routeBook.name}-${index % 4096}`,
        orderId: `route-${routeBook.name}-${index}`,
        side: routeBook.takerSide,
        tif: 1,
        postOnly: false,
        priceTicks: routeBook.limitTicks,
        qtyLots: 1n,
      });
      requireEvent(result.events, 'TRADE', `ROUTED_${routeBook.name}:${index}`);
      routeBook.book = result.state;
    }
  }

  return finishScenario('orderbook.routed_three_hop_roundtrip', routeBooks, swaps, getPerfMs() - startedAt, minTps, {
    fillsPerBook: swaps,
  });
};

const runOrderbookScenarios = (cli: Cli): ScenarioResult[] => [
  runFillScenario(cli.swaps, 1, cli.levels, cli.minTps),
  runFillScenario(cli.swaps, 0, cli.levels, cli.minTps),
  runRestingCancelScenario(cli.swaps, 1, cli.levels, cli.minTps),
  runRestingCancelScenario(cli.swaps, 0, cli.levels, cli.minTps),
  runSelfTradeScenario(cli.swaps, cli.levels, cli.minTps),
  runRoutedThreeHopScenario(cli.swaps, cli.levels, cli.minTps),
];

export const runSwapScenarioBenchmark = async (cli: Cli): Promise<ScenarioBenchmarkResult> => {
  if (cli.warmup > 0) runOrderbookScenarios({ ...cli, swaps: cli.warmup, warmup: 0, minTps: 1 });
  const scenarios = runOrderbookScenarios(cli);
  const runtime = await runSwapRuntimeBenchmark({
    swaps: cli.swaps,
    warmup: cli.warmup,
    minTps: cli.minTps,
    txsPerFrame: 5,
  });
  const aggregateOperations = scenarios.reduce((sum, scenario) => sum + scenario.operations, 0) + runtime.sameSwaps;
  const aggregateElapsedMs = scenarios.reduce((sum, scenario) => sum + scenario.elapsedMs, 0) + runtime.elapsedMs;
  const aggregateTps = aggregateOperations / Math.max(aggregateElapsedMs / 1000, 0.001);
  const passed = scenarios.every((scenario) => scenario.passed) && runtime.passed;
  const output: ScenarioBenchmarkResult = {
    benchmark: 'swap-scenarios',
    rateUnit: 'scenario_iterations_per_second',
    swaps: cli.swaps,
    minTps: cli.minTps,
    passed,
    aggregateOperations,
    aggregateElapsedMs: Number(aggregateElapsedMs.toFixed(3)),
    aggregateTps: Number(aggregateTps.toFixed(2)),
    scenarios,
    runtime,
  };
  if (!passed) {
    const failed = scenarios.filter((scenario) => !scenario.passed).map((scenario) => `${scenario.name}:${scenario.tps}`).join(',');
    throw new Error(`SWAP_SCENARIO_TPS_BELOW_TARGET:${failed || `runtime:${runtime.tps}`}<${cli.minTps}`);
  }
  return output;
};

if (import.meta.main) {
  console.log(JSON.stringify(await runSwapScenarioBenchmark(parseCli(globalThis.process.argv.slice(2))), null, 2));
}
