import { expect, test } from 'bun:test';

import { aggregateMarketSnapshots } from '../../../node/network/relay/market/aggregate';
import { decodeMarketSnapshotPayload, decodeMarketWireMessage, encodeMarketWireMessage } from '../../../node/network/relay/market/wire';
import type { MarketSnapshotPayload } from '../../../node/network/relay/market/snapshot';

const hubId = (hex: string): string => `0x${hex.repeat(64)}`;

const snapshot = (
  hubEntityId: string,
  input: Readonly<{
    bid: string;
    ask: string;
    lastTradePrice: string | null;
    tradeCount: number;
  }>,
): MarketSnapshotPayload => ({
  format: 'exact-price-levels',
  hubEntityId,
  jurisdictionRef: `stack:1:0x${'c'.repeat(40)}`,
  pairId: '1/7',
  depth: 20,
  displayDecimals: 4,
  priceScale: '10000',
  minTradeSize: '0',
  bids: [{ price: input.bid, size: '2', total: '2', orderCount: 1 }],
  asks: [{ price: input.ask, size: '3', total: '3', orderCount: 1 }],
  lastTradePrice: input.lastTradePrice,
  tradeCount: input.tradeCount,
  source: 'orderbookExt',
  entityHeight: 8,
  entityStateHash: `0x${'a'.repeat(64)}`,
  hubUpdatedAt: 10,
  updatedAt: 11,
});

test('relay merges every Hub level and exposes the newest observed committed trade', () => {
  const observations = new Map();
  const first = aggregateMarketSnapshots([
    snapshot(hubId('1'), { bid: '90', ask: '110', lastTradePrice: '100', tradeCount: 2 }),
    snapshot(hubId('2'), { bid: '95', ask: '105', lastTradePrice: '102', tradeCount: 4 }),
  ], 20, 1_000, observations);

  expect(first).toMatchObject({
    source: 'relayAggregate',
    sourceCount: 2,
    pairId: '1/7',
    jurisdictionRef: `stack:1:0x${'c'.repeat(40)}`,
    lastTradePrice: '100',
    lastTradeObservedAt: 1_000,
    lastTradeHubEntityId: hubId('1'),
    bids: [
      { price: '95', size: '2', total: '2' },
      { price: '90', size: '2', total: '4' },
    ],
    asks: [
      { price: '105', size: '3', total: '3' },
      { price: '110', size: '3', total: '6' },
    ],
  });

  const unchanged = aggregateMarketSnapshots([
    snapshot(hubId('1'), { bid: '90', ask: '110', lastTradePrice: '100', tradeCount: 2 }),
    snapshot(hubId('2'), { bid: '95', ask: '105', lastTradePrice: '102', tradeCount: 4 }),
  ], 20, 5_000, observations);
  expect(unchanged.lastTradeObservedAt).toBe(1_000);

  const nextTrade = aggregateMarketSnapshots([
    snapshot(hubId('1'), { bid: '90', ask: '110', lastTradePrice: '101', tradeCount: 3 }),
    snapshot(hubId('2'), { bid: '95', ask: '105', lastTradePrice: '102', tradeCount: 4 }),
  ], 20, 6_000, observations);
  expect(nextTrade.lastTradePrice).toBe('101');
  expect(nextTrade.lastTradeObservedAt).toBe(6_000);
  expect(nextTrade.lastTradeHubEntityId).toBe(hubId('1'));
});

test('relay rejects a Hub trade counter rollback', () => {
  const observations = new Map();
  aggregateMarketSnapshots([
    snapshot(hubId('1'), { bid: '90', ask: '110', lastTradePrice: '100', tradeCount: 2 }),
  ], 20, 1_000, observations);
  expect(() => aggregateMarketSnapshots([
    snapshot(hubId('1'), { bid: '90', ask: '110', lastTradePrice: '99', tradeCount: 1 }),
  ], 20, 2_000, observations)).toThrow('MARKET_TRADE_COUNT_ROLLBACK');
});


test('market limits survive aggregation per hub and malformed limits are rejected', () => {
  const first = { ...snapshot(hubId('1'), { bid: '90', ask: '110', lastTradePrice: null, tradeCount: 0 }), minTradeSize: '10000000' };
  const second = { ...snapshot(hubId('2'), { bid: '90', ask: '110', lastTradePrice: null, tradeCount: 0 }), minTradeSize: '25000000' };
  expect(decodeMarketSnapshotPayload(first).minTradeSize).toBe('10000000');
  expect(aggregateMarketSnapshots([second, first], 20, 1000, new Map()).sources.map(source => source.minTradeSize)).toEqual(['10000000', '25000000']);
  expect(decodeMarketSnapshotPayload({ ...first, minTradeSize: null }).minTradeSize).toBeNull();
  for (const invalid of [undefined, -1, '-1', '01', '1.5', '1e7']) {
    expect(() => decodeMarketSnapshotPayload({ ...first, minTradeSize: invalid })).toThrow();
  }
});

test('a crossed book, of one hub or of two, aggregates without a spread', () => {
  const book = (id: string, bid: string, ask: string) =>
    decodeMarketSnapshotPayload(snapshot(hubId(id), { bid, ask, lastTradePrice: null, tradeCount: 0 }));
  const aggregate = (...books: MarketSnapshotPayload[]) => {
    const payload = aggregateMarketSnapshots(books, 20, 1_000, new Map());
    const message = { type: 'market_snapshot' as const, id: '1', timestamp: 1, payload };
    expect(decodeMarketWireMessage(encodeMarketWireMessage(message))).toEqual(message);
    return payload;
  };
  // A matched maker stays in the book until its Account answers, so a hub can publish this.
  expect(aggregate(book('1', '105', '100'))).toMatchObject({ spread: null, spreadPercent: '-' });
  expect(aggregate(book('1', '90', '100'), book('2', '105', '110'))).toMatchObject({ spread: null, spreadPercent: '-' });
  expect(aggregate(book('1', '100', '100'))).toMatchObject({ spread: '0', spreadPercent: '0.000' });
});

test('a snapshot from before the last seen trade is late, not a rollback', () => {
  for (const [tradeCount, lastTradePrice] of [[0, null], [1, '99']] as const) {
    const observations = new Map();
    const book = { bid: '90', ask: '110' };
    aggregateMarketSnapshots([
      { ...snapshot(hubId('1'), { ...book, lastTradePrice: '100', tradeCount: 2 }), entityHeight: 9 },
    ], 20, 1_000, observations);
    const late = { ...snapshot(hubId('1'), { ...book, lastTradePrice, tradeCount }), entityHeight: 8 };
    const payload = aggregateMarketSnapshots([late], 20, 2_000, observations);
    expect(payload).toMatchObject({ lastTradePrice: '100', lastTradeObservedAt: 1_000, sources: [{ tradeCount: 2 }] });
    const message = { type: 'market_snapshot' as const, id: '1', timestamp: 1, payload };
    expect(decodeMarketWireMessage(encodeMarketWireMessage(message))).toEqual(message);
    expect(() => aggregateMarketSnapshots([{ ...late, entityHeight: 10 }], 20, 3_000, observations))
      .toThrow('MARKET_TRADE_COUNT_ROLLBACK');
  }
});
