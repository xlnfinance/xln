import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSETS, getAsset, MARKETS, NATIVE_ASSETS, units } from '../bridge/markets';
import { Rails, SocketNetwork } from '../bridge/rails';
import { CustodyStore } from '../store';
import { plansOf } from '../tests/fund-ledger';
import { TestCoins } from './coins';
import { marks } from './prices';

const BTC = getAsset('BTC');
const transfer = 'tr_' + '1'.repeat(32);
const outside = 'xlntest-btc-alice';
let root: string;
let clock: number;
let db: Database;
let coins: TestCoins;
const open = () => {
  db = new Database(join(root, 'coins.sqlite'), { create: true, strict: true });
  coins = new TestCoins(db, () => clock);
};
const restart = () => {
  db.close();
  open();
};
const call = async (path: string, body: object) => {
  const response = await coins.handle(
    new Request('http://localhost' + path, { method: 'POST', body: JSON.stringify(body) }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};
const pay = (change: object = {}) =>
  call('/v1/withdrawal', { id: transfer, symbol: 'BTC', address: outside, amount: '0.1', release: true, ...change });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xln-test-coins-'));
  clock = 1_000_000;
  open();
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('simulated networks', () => {
  test('a poll reads the new payments only, and a clock that is set back loses none', () => {
    coins.address('usr_a', 'BTC');
    coins.address('usr_b', 'BTC');
    clock += 15_000;
    const first = coins.deposits(0);
    expect(first.events.filter(event => event.finalized)).toHaveLength(2);
    expect(plansOf(db, () => coins.deposits(first.cursor)).filter(step => /SCAN/.test(step))).toEqual([]);
    clock -= 10_000;
    coins.address('usr_c', 'BTC');
    clock += 15_000;
    const second = coins.deposits(first.cursor);
    expect(second.events.map(event => [event.owner, event.finalized])).toEqual([['usr_c', false], ['usr_c', true]]);
    restart();
    expect(coins.deposits(second.cursor).events).toEqual([]);
  });

  test('a new address gets one first payment, seen twice and never more', () => {
    for (const { symbol } of NATIVE_ASSETS) coins.address('usr_a', symbol);
    const seen = coins.deposits(0);
    expect(seen.events).toHaveLength(NATIVE_ASSETS.length);
    expect(seen.events.every(event => !event.finalized && event.owner === 'usr_a')).toBe(true);
    restart();
    expect(coins.address('usr_a', 'BTC').address).toBe(seen.events[0]!.address);
    expect(coins.deposits(seen.cursor).events).toEqual([]);
    clock += 15_000;
    const final = coins.deposits(seen.cursor);
    expect(final.events.map(event => event.txId)).toEqual(seen.events.map(event => event.txId));
    expect(final.events.every(event => event.finalized && event.confirmations === 3)).toBe(true);
    // The exchange may have crashed before it stored this page, and then asks again.
    expect(coins.deposits(seen.cursor)).toEqual(final);
    expect(coins.deposits(final.cursor).events).toEqual([]);
  });

  test('a lost file stops the networks instead of skipping later deposits', async () => {
    coins.address('usr_a', 'BTC');
    expect((await call('/v1/deposits', { cursor: 2 })).body).toEqual({ error: 'CURSOR_AHEAD' });
  });

  test('a withdrawal is paid once, also after a restart', async () => {
    const first = await pay();
    expect(first.body).toMatchObject({ id: transfer, status: 'sent' });
    restart();
    expect((await pay()).body).toEqual(first.body);
    clock += 15_000;
    expect((await pay({ release: false })).body).toEqual({ ...first.body, status: 'finalized' });
    for (const change of [{ amount: '0.2' }, { address: outside + 'x' }, { symbol: 'LTC' }])
      expect(await pay(change)).toEqual({ status: 400, body: { error: 'TRANSFER_ID_CONFLICT' } });
    expect(coins.deposits(0).events).toEqual([]);
  });

  test('a paused or impossible withdrawal leaves no payment', async () => {
    expect((await pay({ release: false })).body).toEqual({ id: transfer, status: 'pending' });
    for (const address of ['bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', 'xlntest-ltc-alice', 'xlntest-btc-', null])
      expect((await pay({ address })).body).toEqual({ id: transfer, status: 'rejected' });
    expect((await pay({ amount: '0' })).status).toBe(400);
    expect((await pay({ symbol: 'USDC' })).status).toBe(400);
    expect(db.query('SELECT COUNT(*) AS n FROM payments').get()).toEqual({ n: 0 });
  });

  test('only addresses given out here can be paid', async () => {
    const { address } = coins.address('usr_a', 'BTC');
    expect((await call('/test/pay', { symbol: 'BTC', address, amount: '5' })).status).toBe(200);
    expect((await call('/test/pay', { symbol: 'LTC', address, amount: '5' })).body).toEqual({
      error: 'UNKNOWN_ADDRESS',
    });
    expect((await call('/test/pay', { symbol: 'BTC', address: outside, amount: '5' })).status).toBe(400);
    expect(coins.deposits(0).events.map(event => event.amount)).toEqual(['0.0005', '5']);
  });
});

test('the exchange credits a first payment and settles a withdrawal through the socket', async () => {
  const socket = join(root, 'coins.sock');
  const server = Bun.serve({ unix: socket, fetch: request => coins.handle(request) });
  const store = new CustodyStore(join(root, 'custody.sqlite'));
  try {
    const { userId } = store.openWalletSession('0x' + '1'.repeat(40), 'session');
    const config = { mode: 'custody' as const, dbPath: '', enabled: NATIVE_ASSETS.map(asset => asset.symbol), socket };
    const rails = new Rails(store, config, new SocketNetwork(socket));
    const balance = () => units(store.getBalanceAmount(userId, BTC.tokenId), BTC);
    await rails.sync();
    expect(rails.networkName(BTC)).toBe('Bitcoin test network');
    await rails.address(userId, 'BTC');
    await rails.sync();
    expect(rails.list(userId)).toMatchObject([{ status: 'confirming', amount: '0.0005' }]);
    expect(balance()).toBe('0');
    clock += 15_000;
    await rails.sync();
    expect(balance()).toBe('0.0005');

    const request = { symbol: 'BTC', address: outside, amount: '0.0003', fee: '0.00005', clientId: 'withdraw-1' };
    store.approveDestination(userId, { network: 'BTC', address: outside, memo: '' }, 'test');
    await expect(rails.withdraw(userId, { ...request, address: 'bc1qalice' })).rejects.toThrow('INVALID_DESTINATION');
    await rails.withdraw(userId, request);
    await rails.sync();
    expect(rails.list(userId)[0]).toMatchObject({ status: 'sent', amount: '0.00025' });
    clock += 15_000;
    await rails.sync();
    expect(rails.list(userId)[0]).toMatchObject({ status: 'finalized' });
    expect(balance()).toBe('0.0002');
  } finally {
    await server.stop(true);
    store.close();
  }
});

describe('prices', () => {
  const names = 'USDCUSD USDTZUSD XXBTZUSD SOLUSD XXRPZUSD XZECZUSD XDGUSD XXMRZUSD ADAUSD XXLMZUSD BCHUSD NEARUSD';
  const result = Object.fromEntries(
    (names + ' XLTCZUSD TRXUSD').split(' ').map(name => [name, { b: ['0.99'], a: ['1.01'] }]),
  );
  test('every market gets the middle price in its own quote asset', () => {
    const prices = marks({
      error: [],
      result: { ...result, XXBTZUSD: { b: ['40000'], a: ['40002'] } },
    });
    expect(Object.keys(prices).sort()).toEqual(MARKETS.map(market => market.id).sort());
    expect([prices['BTC-USDC'], prices['BTC-WETH'], prices['SOL-USDT']]).toEqual(['40001', '16.0004', '1']);
    // WETH has the committed rate of our hubs. Kraken prices the others.
    expect(ASSETS).toHaveLength(Object.keys(result).length + 1);
  });
  test('a refused, partial or crossed reply gives no price at all', () => {
    const { SOLUSD: _, ...partial } = result;
    expect(() => marks({ error: ['EGeneral:Too many requests'] })).toThrow('PRICE_SOURCE_REFUSED');
    expect(() => marks({ error: [], result: partial })).toThrow();
    expect(() => marks({ error: [], result: { ...result, SOLUSD: { b: ['2'], a: ['1'] } } })).toThrow('PRICE_CROSSED');
  });
});
