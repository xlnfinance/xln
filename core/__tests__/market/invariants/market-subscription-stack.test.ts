import { expect, test } from 'bun:test';
import { createMarketSubscriptionStack } from '../../../node/network/relay/market/subscriptions';
import type { MarketSnapshotPayload } from '../../../node/network/relay/market/snapshot';

type FakeSocket = {
  ip: string;
  sent: unknown[];
  send(payload: string): void;
};

const HUB_ID = `0x${'a'.repeat(64)}`;
const SECOND_HUB_ID = `0x${'b'.repeat(64)}`;

const makeSocket = (ip = '127.0.0.1'): FakeSocket => ({
  ip,
  sent: [],
  send(payload: string) {
    this.sent.push(JSON.parse(payload));
  },
});

const makeSnapshot = (hubEntityId: string, pairId: string, depth: number): MarketSnapshotPayload => ({
  format: 'exact-price-levels',
  hubEntityId,
  jurisdictionRef: `stack:1:0x${'c'.repeat(40)}`,
  pairId,
  depth,
  displayDecimals: 4,
  priceScale: '100000000',
  minTradeSize: '0',
  bids: [],
  asks: [],
  lastTradePrice: null,
  tradeCount: 0,
  source: 'orderbookExt',
  entityHeight: 1,
  entityStateHash: null,
  hubUpdatedAt: 1,
  updatedAt: 1,
});

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

test('market subscription stack subscribes, sends snapshots, and cleans up counters', async () => {
  const ws = makeSocket('10.0.0.1');
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth)),
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-1',
    pairs: ['3/1'],
    depth: 5,
  });

  expect(ws.sent).toHaveLength(2);
  expect(ws.sent[0]).toMatchObject({
    type: 'ack',
    inReplyTo: 'sub-1',
    status: 'market_subscribed',
    data: { hubEntityIds: [HUB_ID], pairs: ['1/3'], depth: 5 },
  });
  expect(ws.sent[1]).toMatchObject({
    type: 'market_snapshot',
    payload: { source: 'relayAggregate', sourceCount: 1, pairId: '1/3', depth: 5 },
  });
  expect(stack.snapshot().total).toBe(1);

  await stack.handleMessage(ws, { type: 'market_unsubscribe', id: 'unsub-1' });
  expect(ws.sent.at(-1)).toEqual({ v: 1, type: 'ack', inReplyTo: 'unsub-1', status: 'market_unsubscribed' });
  expect(stack.snapshot().total).toBe(0);
  stack.clear();
});

test('market subscription stack fetches only the explicitly selected connected Hub', async () => {
  const ws = makeSocket('10.0.0.7');
  const fetchedHubIds: string[] = [];
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID, SECOND_HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => {
      fetchedHubIds.push(hubEntityId);
      return pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth));
    },
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-selected',
    hubEntityIds: [SECOND_HUB_ID],
    pairs: ['1/3'],
    depth: 5,
  });

  expect(fetchedHubIds).toEqual([SECOND_HUB_ID]);
  expect(ws.sent[0]).toMatchObject({
    type: 'ack',
    data: { hubEntityIds: [SECOND_HUB_ID] },
  });
  expect(ws.sent[1]).toMatchObject({
    type: 'market_snapshot',
    payload: { sourceCount: 1, sources: [{ hubEntityId: SECOND_HUB_ID }] },
  });
  stack.clear();
});

test('explicit Hub selection leaves follow-all mode without retaining old venues', async () => {
  const ws = makeSocket('10.0.0.8');
  const fetchedHubIds: string[] = [];
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID, SECOND_HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => {
      fetchedHubIds.push(hubEntityId);
      return pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth));
    },
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-follow-all',
    pairs: ['1/3'],
    depth: 5,
  });
  fetchedHubIds.length = 0;

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-explicit',
    hubEntityIds: [SECOND_HUB_ID],
    pairs: ['1/3'],
    depth: 5,
    replace: false,
  });

  expect(fetchedHubIds).toEqual([SECOND_HUB_ID]);
  expect(ws.sent.at(-2)).toMatchObject({
    type: 'ack',
    inReplyTo: 'sub-explicit',
    data: { hubEntityIds: [SECOND_HUB_ID] },
  });
  stack.clear();
});

test('market subscription stack accepts cross-j venue ids without numeric-pair coercion', async () => {
  const ws = makeSocket('10.0.0.2');
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth)),
  });
  const venueId = `cross:stack:1:0x${'b'.repeat(40)}:3/stack:2:0x${'c'.repeat(40)}:3`;

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-cross',
    pairs: [venueId],
    depth: 5,
  });

  expect(ws.sent).toHaveLength(2);
  expect(ws.sent[0]).toMatchObject({
    type: 'ack',
    inReplyTo: 'sub-cross',
    status: 'market_subscribed',
    data: { hubEntityIds: [HUB_ID], pairs: [venueId], depth: 5 },
  });
  expect(ws.sent[1]).toMatchObject({
    type: 'market_snapshot',
    payload: { source: 'relayAggregate', sourceCount: 1, pairId: venueId, depth: 5 },
  });
  expect(stack.snapshot().total).toBe(1);
  stack.clear();
});

test('market subscription stack preserves semantic cross-j venue order', async () => {
  const ws = makeSocket('10.0.0.3');
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth)),
  });
  const venueId = 'cross:tron:2/testnet:1';

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-cross-order',
    pairs: [venueId],
    depth: 5,
  });

  expect(ws.sent[0]).toMatchObject({
    type: 'ack',
    inReplyTo: 'sub-cross-order',
    status: 'market_subscribed',
    data: { pairs: [venueId] },
  });
  expect(ws.sent[1]).toMatchObject({
    type: 'market_snapshot',
    payload: { pairId: venueId },
  });
  stack.clear();
});

test('market subscription stack reports terminal no-market when a valid subscription has no snapshots', async () => {
  const ws = makeSocket('10.0.0.4');
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: () => [],
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-empty',
    pairs: ['1/2'],
    depth: 5,
  });

  expect(ws.sent).toHaveLength(2);
  expect(ws.sent[0]).toMatchObject({
    type: 'ack',
    inReplyTo: 'sub-empty',
    status: 'market_subscribed',
  });
  expect(ws.sent[1]).toEqual({
    v: 1,
    type: 'market_status',
    inReplyTo: 'sub-empty',
    status: 'no_market',
    data: { hubEntityIds: [HUB_ID], pairs: ['1/2'], depth: 5 },
  });
  stack.clear();
});

test('market subscription stack rejects overbroad subscriptions', async () => {
  const ws = makeSocket();
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 2,
    maxCellsPerSubscription: 2,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: () => [],
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-wide',
    pairs: ['1/2', '1/3', '1/4'],
  });

  expect(ws.sent).toEqual([
    {
      v: 1,
      type: 'error',
      inReplyTo: 'sub-wide',
      code: 'E_BAD_QUERY',
      error: 'market subscription too broad: cells=3 max=2',
    },
  ]);
  expect(stack.snapshot().total).toBe(0);
  stack.clear();
});

test('market subscription stack reports snapshot fetch errors instead of leaving subscribers waiting', async () => {
  const ws = makeSocket('10.0.0.3');
  const handlerErrors: unknown[] = [];
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: () => {
      const error = new Error(`Unknown market hub: ${HUB_ID}`) as Error & { code?: string };
      error.code = 'E_UNKNOWN_HUB';
      throw error;
    },
    onHandlerError: error => handlerErrors.push(error),
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-unknown-hub',
    pairs: ['1/2'],
    depth: 5,
  });

  expect(ws.sent).toHaveLength(2);
  expect(ws.sent[0]).toMatchObject({
    type: 'ack',
    inReplyTo: 'sub-unknown-hub',
    status: 'market_subscribed',
  });
  expect(ws.sent[1]).toEqual({
    v: 1,
    type: 'error',
    inReplyTo: 'sub-unknown-hub',
    code: 'E_UNKNOWN_HUB',
    error: `Unknown market hub: ${HUB_ID}`,
  });
  expect(handlerErrors).toHaveLength(1);
  expect(stack.snapshot().total).toBe(0);
  stack.clear();
});

test('market subscription publisher removes failing subscribers instead of repeating snapshot errors', async () => {
  const ws = makeSocket('10.0.0.5');
  const handlerErrors: unknown[] = [];
  let fetchCalls = 0;
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => {
      fetchCalls += 1;
      if (fetchCalls > 1) {
        const error = new Error('snapshot builder failed') as Error & { code?: string };
        error.code = 'E_SNAPSHOT_FAILED';
        throw error;
      }
      return pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth));
    },
    onHandlerError: error => handlerErrors.push(error),
  });

  await stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-publisher-fail',
    pairs: ['1/2'],
    depth: 5,
  });
  expect(stack.snapshot().total).toBe(1);

  await wait(1_150);
  expect(ws.sent.at(-1)).toEqual({
    v: 1,
    type: 'error',
    code: 'E_SNAPSHOT_FAILED',
    error: 'snapshot builder failed',
  });
  expect(handlerErrors).toHaveLength(1);
  expect(stack.snapshot().total).toBe(0);

  const sentAfterCleanup = ws.sent.length;
  const errorsAfterCleanup = handlerErrors.length;
  await wait(1_150);
  expect(ws.sent).toHaveLength(sentAfterCleanup);
  expect(handlerErrors).toHaveLength(errorsAfterCleanup);
  stack.clear();
});

test('market subscription cleanup survives failure to send the structured socket error', async () => {
  const handlerErrors: unknown[] = [];
  let sends = 0;
  const ws = {
    ip: '10.0.0.6',
    sent: [] as unknown[],
    send(payload: string) {
      sends += 1;
      if (sends > 1) throw new Error('market socket closed');
      this.sent.push(JSON.parse(payload));
    },
  };
  const stack = createMarketSubscriptionStack<typeof ws>({
    maxSubscriptions: 2,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 4,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) =>
      pairIds.map(pairId => makeSnapshot(hubEntityId, pairId, depth)),
    onHandlerError: error => handlerErrors.push(error),
  });

  await expect(stack.handleMessage(ws, {
    type: 'market_subscribe',
    id: 'sub-send-fail',
    pairs: ['1/2'],
    depth: 5,
  })).resolves.toBeUndefined();

  expect(stack.snapshot().total).toBe(0);
  expect(handlerErrors.map(error => error instanceof Error ? error.message : String(error)))
    .toEqual(['market socket closed', 'market socket closed']);
  stack.clear();
});

test('a trade between the fetches of two depths drops no viewer', async () => {
  const sockets = [10, 20, 10].map((depth, index) => ({ depth, ws: makeSocket(`10.0.1.${index}`) }));
  let trades = 5;
  let publishing = false;
  const stack = createMarketSubscriptionStack<FakeSocket>({
    maxSubscriptions: 3,
    maxSubscriptionsPerIp: 1,
    maxCellsPerSubscription: 20,
    getClientIp: socket => socket.ip,
    getConnectedHubEntityIds: () => [HUB_ID],
    fetchSnapshots: (hubEntityId, pairIds, depth) => {
      if (publishing && depth === 20) trades += 1;
      return pairIds.map(pairId => ({
        ...makeSnapshot(hubEntityId, pairId, depth),
        entityHeight: trades, tradeCount: trades, lastTradePrice: String(100 + trades),
      }));
    },
  });
  for (const { depth, ws } of sockets) {
    await stack.handleMessage(ws, { type: 'market_subscribe', id: 'sub', pairs: ['1/3'], depth });
  }
  publishing = true;
  await wait(1_300);
  expect(trades).toBeGreaterThan(5);
  expect(stack.snapshot().total).toBe(3);
  // The third viewer shares the older snapshot of the first, but not its older trade.
  expect(sockets[2]?.ws.sent.at(-1)).toMatchObject({ type: 'market_snapshot', payload: { lastTradePrice: '106' } });
  stack.clear();
});
