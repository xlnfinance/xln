import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Listing } from '../../bridge/listing';
import { ASSETS, atoms, getAsset, getMarket, MARKETS, NATIVE_ASSETS } from '../../bridge/markets';
import { Rails } from '../../bridge/rails';
import { Exchange, FEE_ACCOUNT } from '../../exchange/exchange';
import { MarketMaker } from '../../market-maker';
import { reconcileFile } from '../../reconcile';
import { CustodyStore } from '../../store';
import { fundLedger } from '../../tests/fund-ledger';
import { LEVELS, testLadder } from './ladder';
import { TestTrades } from './trades';

const DOLLARS: Record<string, number> = {
  BTC: 98200,
  SOL: 170,
  XRP: 2.4,
  ZEC: 280,
  DOGE: 0.22,
  XMR: 360,
  ADA: 0.78,
  XLM: 0.32,
  BCH: 480,
  NEAR: 4,
  LTC: 100,
  TRX: 0.22,
  USDC: 1,
  USDT: 0.9995,
  WETH: 2500,
};
const clock = Date.now;
let now = 0;
let dir: string;
let path: string;
let store: CustodyStore;
let exchange: Exchange;
let listing: Listing;
let owners: { maker: string; taker: string; customer: string };
let env: Record<string, string>;
let maker: MarketMaker;

const config = () => ({ dbPath: path, mode: 'custody' as const, enabled: NATIVE_ASSETS.map(asset => asset.symbol) });
const runtime = (digit: string) => '0x' + digit.repeat(40);
/** Reference prices, moved by a share of every dollar price. */
function publish(move: (symbol: string) => number = () => 1) {
  const prices = Object.fromEntries(
    MARKETS.map(({ id, base, quote }) => [
      id,
      ((DOLLARS[base.symbol]! * move(base.symbol)) / DOLLARS[quote.symbol]!).toFixed(6),
    ]),
  );
  writeFileSync(env['BRIDGE_MM_MARKS']!, JSON.stringify({ timestamp: now, prices }));
  store.setStateNumber('native_last_poll', now);
  return prices;
}
const count = (table: string) => store.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;

beforeEach(() => {
  now = clock();
  Date.now = () => now;
  dir = mkdtempSync(join(tmpdir(), 'xln-books-'));
  path = join(dir, 'custody.sqlite');
  store = new CustodyStore(path);
  new Rails(store, config());
  listing = new Listing(store.db, false);
  for (const { id } of MARKETS) listing.change(id, { phase: 'full' }, { actor: 'test', note: 'open' });
  exchange = new Exchange(store.db, listing);
  owners = {
    maker: store.openWalletSession(runtime('a'), 'maker').userId,
    taker: store.openWalletSession(runtime('b'), 'taker').userId,
    customer: store.openWalletSession(runtime('c'), 'customer').userId,
  };
  for (const asset of ASSETS) {
    const dollars = (value: number) => atoms((value / DOLLARS[asset.symbol]!).toFixed(6), asset);
    fundLedger(store, owners.maker, asset.tokenId, dollars(asset.network === 'XLN' ? 40_000 : 10_000));
    fundLedger(store, owners.taker, asset.tokenId, dollars(1500));
  }
  env = {
    BRIDGE_MM_RUNTIME: runtime('a'),
    BRIDGE_MM_MARKS: join(dir, 'marks.json'),
    BRIDGE_MM_LIMITS: JSON.stringify(
      Object.fromEntries(MARKETS.map(({ id, quote }) => [id, quote.symbol === 'WETH' ? '0.5' : '1300'])),
    ),
  };
  maker = new MarketMaker(store, config(), env, testLadder);
});
afterEach(() => {
  Date.now = clock;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('every market shows a full, uneven, uncrossed book around its reference price', () => {
  const prices = publish();
  expect(maker.tick()).toBe('quoting');
  for (const { id, quote } of MARKETS) {
    const { bids, asks } = exchange.book(id);
    expect([id, bids.length, asks.length]).toEqual([id, LEVELS, LEVELS]);
    const value = (row: { price: string }) => Number(row.price) / Number(prices[id]);
    expect(value(bids[0]!)).toBeLessThan(1);
    expect(value(asks[0]!)).toBeGreaterThan(1);
    expect(value(asks[0]!) - value(bids[0]!)).toBeLessThan(0.003);
    expect(value(bids.at(-1)!)).toBeGreaterThan(0.97);
    expect(new Set(asks.map(row => row.amount)).size).toBeGreaterThan(3);
    expect(atoms(bids[0]!.price, quote) > 0n).toBe(true);
  }
});

test('a small move of the price replaces a few levels, and the others keep their place in the queue', () => {
  publish();
  maker.tick();
  const before = new Map(exchange.account(owners.maker).orders.map(order => [order.id, order]));
  const total = count('exchange_orders');
  now += 10_000;
  publish(() => 1.0004);
  expect(maker.tick()).toBe('quoting');
  const open = exchange.account(owners.maker).orders.filter(order => order.status === 'open');
  expect(open).toHaveLength(total);
  expect(open.filter(order => before.has(order.id)).length).toBeGreaterThan(total * 0.85);
  // The price comes back: the same levels return with the same sizes.
  const shape = (id: string) => JSON.stringify([exchange.book(id).bids, exchange.book(id).asks]);
  const moved = shape('BTC-USDC');
  now += 10_000;
  publish();
  maker.tick();
  now += 10_000;
  publish(() => 1.0004);
  maker.tick();
  expect(shape('BTC-USDC')).toBe(moved);
});

test('a customer is filled exactly at the listed price and size, and every balance is proven', () => {
  publish();
  maker.tick();
  const { base, quote } = getMarket('BTC-USDC');
  fundLedger(store, owners.customer, quote.tokenId, atoms('5000', quote));
  const [ask, next] = exchange.book('BTC-USDC').asks;
  const holds = (owner: string, symbol: string) => {
    const asset = getAsset(symbol);
    const held = exchange.account(owner).held[symbol] ?? '0';
    return store.getBalanceAmount(owner, asset.tokenId) + (held === '0' ? 0n : atoms(held, asset));
  };
  const before = { usd: holds(owners.maker, 'USDC'), btc: holds(owners.maker, 'BTC') };
  const order = exchange.place(owners.customer, {
    market: 'BTC-USDC',
    side: 'buy',
    amount: ask!.amount,
    price: ask!.price,
    timeInForce: 'FOK',
    postOnly: false,
    clientOrderId: 'buy',
  });
  expect(order.status).toBe('filled');
  const size = atoms(ask!.amount, base);
  const cost = (size * atoms(ask!.price, quote)) / 10n ** 8n;
  const fee = size / 1000n;
  expect(holds(owners.customer, 'USDC')).toBe(atoms('5000', quote) - cost);
  expect(holds(owners.customer, 'BTC')).toBe(size - fee);
  expect(holds(owners.maker, 'USDC')).toBe(before.usd + cost);
  expect(holds(owners.maker, 'BTC')).toBe(before.btc - size);
  expect(store.getBalanceAmount(FEE_ACCOUNT, base.tokenId)).toBe(fee);
  expect(exchange.book('BTC-USDC').asks[0]).toEqual(next!);
  now += 3000;
  maker.tick();
  expect(exchange.book('BTC-USDC').asks[0]).toEqual(ask!);
  expect(reconcileFile(path).ok).toBe(true);
});

test('hours of quotes and trades keep the ledger small, proven and readable for another process', () => {
  const other = new CustodyStore(path);
  const reader = new Exchange(other.db, new Listing(other.db, false));
  // A fixed sequence, so that a failure can be repeated.
  let state = 7;
  const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
  const trades = new TestTrades(store, exchange, listing, owners.taker, random);
  const drift = new Map(Object.keys(DOLLARS).map(symbol => [symbol, 1]));
  let placed = 0;
  try {
    let prices = publish();
    for (let second = 0; second < 6000; second += 5) {
      now += 5000;
      if (second % 10 === 0) {
        for (const [symbol, value] of drift) drift.set(symbol, value * (1 + (random() - 0.5) * 0.0005));
        prices = publish(symbol => drift.get(symbol)!);
      }
      expect(maker.tick()).toBe('quoting');
      if (trades.tick(prices, now)) placed++;
      if (second % 600 === 0) {
        const id = MARKETS[(second / 600) % MARKETS.length]!.id;
        const { bids, asks } = reader.book(id);
        expect({ bids, asks }).toEqual({ bids: exchange.book(id).bids, asks: exchange.book(id).asks });
      }
    }
    const orders = count('exchange_orders');
    console.info({ placed, orders, mb: statSync(path).size / 1e6 });
    // 36 markets with 40 orders each, the quotes whose lease still runs, and the orders of the trades.
    expect(orders).toBeLessThan(4_000);
    expect(statSync(path).size).toBeLessThan(6_000_000);
    expect(placed).toBeGreaterThan(200);
    const silent = MARKETS.filter(({ id }) => !exchange.book(id).trades.length);
    expect(silent).toEqual([]);
    const report = reconcileFile(path);
    expect(report.ok).toBe(true);
    expect(report.trades).toBe(placed);
    maker.stop();
    expect(exchange.account(owners.maker).held).toEqual({});
    expect(reconcileFile(path).ok).toBe(true);
  } finally {
    other.close();
  }
}, 60_000);

test('1,000 moves of the price without a trade leave only the open quotes and those of the last lease', () => {
  maker.stop();
  const few = MARKETS.filter(market => market.base.symbol === 'BTC');
  const limits = few.map(({ id, quote }) => [id, quote.symbol === 'WETH' ? '0.5' : '1300']);
  maker = new MarketMaker(
    store,
    config(),
    { ...env, BRIDGE_MM_LIMITS: JSON.stringify(Object.fromEntries(limits)) },
    testLadder,
  );
  const total = () => {
    const held = exchange.account(owners.maker).held;
    return ASSETS.map(asset => {
      const hold = held[asset.symbol] ?? '0';
      return store.getBalanceAmount(owners.maker, asset.tokenId) + (hold === '0' ? 0n : atoms(hold, asset));
    });
  };
  const before = total();
  for (let move = 0; move < 1000; move++) {
    now += 10_000;
    publish(() => 1 + 0.02 * Math.sin(move / 40));
    expect(maker.tick()).toBe('quoting');
  }
  const open = exchange.account(owners.maker).orders.filter(order => order.status === 'open').length;
  expect(open).toBe(few.length * LEVELS * 2);
  const orders = count('exchange_orders');
  const lately = store.db
    .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM exchange_orders WHERE status<>'open' AND expires_at>?")
    .get(now)!.n;
  // One ended quote for each market may hold the newest ledger row.
  expect(orders).toBeLessThanOrEqual(open + lately + few.length);
  expect(count('exchange_ledger')).toBe(open + 2 * (orders - open));
  expect(total()).toEqual(before);
  expect(reconcileFile(path).ok).toBe(true);
}, 60_000);

test('old quotes of other accounts, manual orders and orders with a fill are never forgotten', () => {
  const forget = () => exchange.replaceQuotes(owners.maker, [], 0);
  const { base, quote } = getMarket('BTC-USDC');
  const bid = {
    market: 'BTC-USDC',
    side: 'buy' as const,
    amount: '0.002',
    timeInForce: 'GTC' as const,
    postOnly: true,
  };
  fundLedger(store, owners.customer, quote.tokenId, atoms('5000', quote));
  fundLedger(store, owners.customer, base.tokenId, atoms('1', base));
  const lease = now + 1000;
  exchange.place(owners.maker, { ...bid, price: '90000', clientOrderId: 'lost' }, lease);
  exchange.place(owners.maker, { ...bid, price: '90001', clientOrderId: 'traded' }, lease);
  exchange.place(owners.customer, { ...bid, price: '80000', clientOrderId: 'foreign' }, lease);
  const manual = exchange.place(owners.maker, { ...bid, price: '70000', clientOrderId: 'manual' });
  exchange.place(owners.customer, {
    ...bid,
    side: 'sell',
    amount: '0.001',
    price: '90001',
    timeInForce: 'FOK',
    postOnly: false,
    clientOrderId: 'hit',
  });
  exchange.cancel(owners.maker, manual.id);
  now += 2000;
  exchange.sweep();
  // The newest row of the market belongs to one of these orders. It has to stay until another one follows.
  exchange.place(owners.customer, { ...bid, price: '60000', clientOrderId: 'later' });
  forget();
  const left = store.db.query<{ client_id: string }, []>('SELECT client_id FROM exchange_orders ORDER BY seq').all();
  expect(left.map(row => row.client_id)).toEqual(['traded', 'foreign', 'manual', 'hit', 'later']);
  expect(reconcileFile(path).ok).toBe(true);
});

test('a batch that is sent again is recognised while its lease runs and refused afterwards', () => {
  const batch = (id: string, price: string) => [
    {
      market: 'BTC-USDC',
      side: 'buy' as const,
      amount: '0.002',
      price,
      timeInForce: 'GTC' as const,
      postOnly: true,
      clientOrderId: id,
    },
  ];
  const lease = now + 30_000;
  const [first] = exchange.replaceQuotes(owners.maker, batch('first', '90000'), lease);
  exchange.replaceQuotes(owners.maker, batch('second', '90001'), lease + 1000);
  now += 1000;
  exchange.replaceQuotes(owners.maker, batch('third', '90002'), lease + 2000);
  const again = exchange.replaceQuotes(owners.maker, batch('first', '90000'), lease);
  expect([again[0]!.id, again[0]!.status]).toEqual([first!.id, 'cancelled']);
  expect(exchange.book('BTC-USDC').bids.map(row => row.price)).toEqual(['90002']);
  now = lease + 1500;
  exchange.replaceQuotes(owners.maker, batch('fourth', '90003'), now + 30_000);
  const ids = store.db.query<{ client_id: string }, []>('SELECT client_id FROM exchange_orders ORDER BY seq').all();
  expect(ids.map(row => row.client_id)).toEqual(['third', 'fourth']);
  expect(() => exchange.replaceQuotes(owners.maker, batch('first', '90000'), lease)).toThrow('lease');
  expect(exchange.book('BTC-USDC').bids.map(row => row.price)).toEqual(['90003']);
});
