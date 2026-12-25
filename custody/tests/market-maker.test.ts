import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BridgeConfig } from '../bridge/bridge-config';
import { Listing } from '../bridge/listing';
import { Exchange } from '../exchange/exchange';
import { SIMULATION_ACCOUNT } from '../exchange/exchange-maker-plan';
import { MarketMaker } from '../market-maker';
import { ASSETS, MARKETS, atoms, getAsset, getMarket } from '../bridge/markets';
import { CustodyStore } from '../store';

const pair = 'BTC-USDC';
const runtime = '0x' + 'a'.repeat(40);
let dir: string;
let store: CustodyStore;
let exchange: Exchange;
let config: BridgeConfig;
let env: { BRIDGE_MM_MARKS: string; BRIDGE_MM_RUNTIME: string; BRIDGE_MM_LIMITS: string };
const clock = Date.now;
let now = 0;
let listing: Listing;

beforeEach(() => {
  now = clock();
  Date.now = () => now;
  dir = mkdtempSync(join(tmpdir(), 'xln-maker-'));
  config = { dbPath: join(dir, 'test.sqlite'), mode: 'custody', enabled: ['BTC'] };
  store = new CustodyStore(config.dbPath);
  listing = new Listing(store.db, false);
  listing.change(pair, { phase: 'full', minNotional: '0' }, { actor: 'test', note: 'open' });
  exchange = new Exchange(store.db, listing);
  env = {
    BRIDGE_MM_MARKS: join(dir, 'marks.json'),
    BRIDGE_MM_RUNTIME: runtime,
    BRIDGE_MM_LIMITS: JSON.stringify({ [pair]: '250' }),
  };
});
afterEach(() => {
  Date.now = clock;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function credit(userId: string, symbol: string, value: string) {
  const token = getAsset(symbol);
  store.db.transaction(() => store.moveAvailable(userId, token.tokenId, atoms(value, token)))();
}
function existingAccount() {
  const { userId } = store.openWalletSession(runtime, 'test-token');
  credit(userId, 'USDC', '500');
  credit(userId, 'BTC', '1');
  return userId;
}
function marks(price = '90000', timestamp = now) {
  writeFileSync(env.BRIDGE_MM_MARKS, JSON.stringify({ timestamp, prices: { [pair]: price } }));
}
function count() {
  return store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM exchange_orders').get()?.n;
}

describe('bridge market maker', () => {
  test('simulation makes every configured pair two-sided, persists finite inventory and preserves queue priority', () => {
    const simulation = { ...config, mode: 'simulation' as const };
    const maker = new MarketMaker(store, simulation, {});
    expect(maker.tick()).toBe('quoting');
    for (const { id } of MARKETS) {
      const { bids, asks } = exchange.book(id);
      expect(bids).toHaveLength(6);
      expect(asks).toHaveLength(6);
    }
    const initial = count();
    const first = exchange.account(SIMULATION_ACCOUNT).orders[0]!;
    now += 295000;
    expect(maker.tick()).toBe('quoting');
    expect(count()).toBe(initial);
    const renewed = exchange.account(SIMULATION_ACCOUNT).orders[0]!;
    expect(renewed.id).toBe(first.id);
    expect(renewed.expiresAt).toBeGreaterThan(first.expiresAt!);
    const ask = exchange.book(pair).asks[0]!;
    credit('customer', 'USDC', '10000');
    expect(
      exchange.place('customer', {
        market: pair,
        side: 'buy',
        amount: ask.amount,
        price: ask.price,
        timeInForce: 'FOK',
        postOnly: false,
        clientOrderId: 'take',
      }).status,
    ).toBe('filled');
    expect(maker.tick()).toBe('quoting');
    expect(exchange.book(pair).asks).toHaveLength(6);
    expect(count()).toBe(initial! + 1 + 1); // One taker and the level that it took. The others keep their place.
    maker.stop();
    const inventory = () => ASSETS.map(asset => store.getBalanceAmount(SIMULATION_ACCOUNT, asset.tokenId));
    const previous = inventory();
    const restart = new MarketMaker(store, simulation, {});
    expect(inventory()).toEqual(previous);
    restart.stop();
    expect(exchange.account(SIMULATION_ACCOUNT).held).toEqual({});
    expect(() => new MarketMaker(store, config, env)).toThrow('BRIDGE_DATABASE_MODE_MISMATCH');
  });

  test('custody requires origin, per-market limits, funded wallet and live native daemon', () => {
    expect(() => new MarketMaker(store, config, { ...env, BRIDGE_MM_LIMITS: '{}' })).toThrow('BRIDGE_MM_LIMITS');
    expect(() => new MarketMaker(store, config, { ...env, BRIDGE_MM_LIMITS: '{"SOL-USDC":"50"}' })).toThrow(
      'not enabled',
    );
    expect(() => new MarketMaker(store, config, env)).toThrow('funded account');
    const { userId } = store.openWalletSession(runtime, 'test-token');
    const maker = new MarketMaker(store, config, env);
    marks();
    expect(maker.tick()).toBe('waiting');
    store.setStateNumber('native_last_poll', now);
    expect(maker.tick()).toBe('no liquidity');
    expect(exchange.account(userId).orders).toEqual([]);
    credit(userId, 'BTC', '0.0001');
    expect(maker.tick()).toBe('quoting');
    expect(exchange.book(pair).bids).toEqual([]);
    expect(exchange.account(userId).held).toEqual({ BTC: '0.0001' });
    expect(exchange.book('BTC-USDT').asks).toEqual([]);
    expect(exchange.book('SOL-USDC').asks).toEqual([]);
    maker.stop();
    expect(store.getBalanceAmount(userId, getAsset('BTC').tokenId)).toBe(10000n);
  });

  test('custody obeys exact quote budgets, withdraws stale or invalid marks, and never touches manual orders', () => {
    const userId = existingAccount();
    const manual = exchange.place(userId, {
      market: pair,
      side: 'sell',
      amount: '0.1',
      price: '110000',
      postOnly: false,
      timeInForce: 'GTC',
      clientOrderId: 'manual',
    });
    const maker = new MarketMaker(store, config, env);
    store.setStateNumber('native_last_poll', now);
    expect(maker.tick()).toBe('waiting');
    marks();
    expect(maker.tick()).toBe('quoting');
    const account = exchange.account(userId);
    const { base, quote } = getMarket(pair);
    for (const side of ['buy', 'sell']) {
      const orders = account.orders.filter(o => o.side === side && o.expiresAt !== null);
      expect(orders).toHaveLength(6);
      const volume = orders.reduce(
        (sum, o) => sum + (atoms(o.price, quote) * atoms(o.amount, base)) / 10n ** BigInt(base.decimals),
        0n,
      );
      expect(volume <= atoms('250', quote)).toBe(true);
      expect(orders.every(o => o.postOnly && o.expiresAt === now + 30000)).toBe(true);
    }
    const initial = count();
    marks('90000');
    maker.tick();
    expect(count()).toBe(initial);
    marks('93000');
    maker.tick();
    expect(count()).toBe(initial! + 12);
    store.setStateNumber('native_last_poll', 0);
    expect(maker.tick()).toBe('waiting');
    expect(exchange.account(userId).held).toEqual({ BTC: '0.1' });
    store.setStateNumber('native_last_poll', now);
    for (const time of [now - 30000, now + 1000]) {
      marks('93000', time);
      expect(maker.tick()).toBe('waiting');
    }
    marks();
    expect(maker.tick()).toBe('quoting');
    writeFileSync(env.BRIDGE_MM_MARKS, '{');
    expect(maker.tick()).toBe('waiting');
    maker.stop();
    expect(exchange.book(pair).asks).toEqual([{ amount: manual.amount, price: manual.price }]);
    expect(store.getBalanceAmount(userId, base.tokenId)).toBe(atoms('0.9', base));
    expect(store.getBalanceAmount(userId, quote.tokenId)).toBe(atoms('500', quote));
  });

  test('a mark past the maker\x27s own manual sell or buy never crosses it, on initial or scoped ticks', () => {
    const userId = existingAccount();
    const { quote } = getMarket(pair);
    const manualSell = exchange.place(userId, {
      market: pair,
      side: 'sell',
      amount: '0.1',
      price: '110000',
      postOnly: false,
      timeInForce: 'GTC',
      clientOrderId: 'manual-sell',
    });
    const maker = new MarketMaker(store, config, env);
    store.setStateNumber('native_last_poll', now);
    // Initial unscoped tick past manual sell.
    marks('111000');
    expect(maker.tick()).toBe('quoting');
    const checkNoCrossSell = () => {
      const leasedBids = exchange.account(userId).orders.filter(o => o.status === 'open' && o.side === 'buy' && o.expiresAt !== null);
      expect(leasedBids.every(o => atoms(o.price, quote) < atoms(manualSell.price, quote))).toBe(true);
      expect(exchange.account(userId).orders.find(o => o.id === manualSell.id)?.status).toBe('open');
    };
    checkNoCrossSell();
    // Scoped repricing tick staying past manual sell.
    now += 1000;
    marks('112000');
    expect(maker.tick()).toBe('quoting');
    checkNoCrossSell();
    exchange.cancel(userId, manualSell.id);
    // Mirror: manual buy below a falling mark (unscoped then scoped).
    const manualBuy = exchange.place(userId, {
      market: pair,
      side: 'buy',
      amount: '0.002',
      price: '89000',
      postOnly: false,
      timeInForce: 'GTC',
      clientOrderId: 'manual-buy',
    });
    const checkNoCrossBuy = () => {
      const leasedAsks = exchange.account(userId).orders.filter(o => o.status === 'open' && o.side === 'sell' && o.expiresAt !== null);
      expect(leasedAsks.every(o => atoms(o.price, quote) > atoms(manualBuy.price, quote))).toBe(true);
      expect(exchange.account(userId).orders.find(o => o.id === manualBuy.id)?.status).toBe('open');
    };
    now += 40_000; // force unscoped tick
    store.setStateNumber('native_last_poll', now);
    marks('88000');
    expect(maker.tick()).toBe('quoting');
    checkNoCrossBuy();
    now += 1000; // scoped repricing
    marks('87000');
    expect(maker.tick()).toBe('quoting');
    checkNoCrossBuy();
    maker.stop();
  });

  test('sub-tick marks preserve identical orders and holds but still reprice across a level boundary', () => {
    const owner = existingAccount();
    const maker = new MarketMaker(store, config, env);
    store.setStateNumber('native_last_poll', now);
    const snapshot = () => ({
      orders: exchange.account(owner).orders.map(order => order.id),
      held: exchange.account(owner).held,
      posts: store.db.query('SELECT COUNT(*) FROM exchange_ledger').get(),
    });
    marks('90000.001');
    expect(maker.tick()).toBe('quoting');
    const initial = snapshot();
    marks('90000.001001');
    expect(maker.tick()).toBe('quoting');
    expect(snapshot()).toEqual(initial);
    // Same mid-price tick, but at this exact boundary all bid levels move down a tick.
    marks('90000');
    expect(maker.tick()).toBe('quoting');
    expect(count()).toBe(initial.orders.length + 6);
    expect(exchange.account(owner).orders.filter(o => o.status === 'open' && initial.orders.includes(o.id))).toHaveLength(6);
    maker.stop();
  });

  test('a market that leaves the plan loses its quotes while another keeps trading', () => {
    existingAccount();
    const other = 'BTC-USDT';
    listing.change(other, { phase: 'full', minNotional: '0' }, { actor: 'test', note: 'open' });
    const maker = new MarketMaker(store, config, { ...env, BRIDGE_MM_LIMITS: `{"${pair}":"250","${other}":"250"}` });
    store.setStateNumber('native_last_poll', now);
    writeFileSync(
      env.BRIDGE_MM_MARKS,
      JSON.stringify({ timestamp: now, prices: { [pair]: '90000', [other]: '90000' } }),
    );
    expect(maker.tick()).toBe('quoting');
    listing.change(pair, { phase: 'cancel' }, { actor: 'test', note: 'stop' });
    expect(maker.tick()).toBe('quoting');
    expect(exchange.book(pair).asks).toEqual([]);
    expect(exchange.book(other).asks).not.toEqual([]);
    maker.stop();
  });

  test.each([
    ['a renewed lease', '90000', 29_999, false],
    ['the lease of a new quote', '91000', 29_999, false],
    ['the market phase', '91000', 0, true],
  ])('%s may end between any two clock reads of a tick without stopping the maker', (_, price, age, closing) => {
    const userId = existingAccount();
    const maker = new MarketMaker(store, config, env);
    const signed = { actor: 'test', note: 'schedule' };
    const states = new Set<string>();
    let left = 0;
    // One more clock read happens before the end each time, until a whole tick fits before it.
    for (let reads = 1; left <= 0; reads++) {
      now += 100_000;
      listing.change(pair, { phase: 'full' }, signed);
      store.setStateNumber('native_last_poll', now);
      marks();
      expect(maker.tick()).toBe('quoting');
      marks(price, now - age);
      if (closing) listing.change(pair, { phase: 'cancel' }, { ...signed, starts: now + 1 });
      left = reads;
      Date.now = () => (left-- > 0 ? now : now + 1);
      states.add(maker.tick());
      Date.now = () => now;
    }
    expect([...states].sort()).toEqual(['quoting', 'waiting']);
    maker.stop();
    expect(exchange.account(userId).held).toEqual({});
    expect(store.getBalanceAmount(userId, getAsset('USDC').tokenId)).toBe(atoms('500', getAsset('USDC')));
  });

  test('stale process cannot disturb a replacement and the exchange expires abandoned native quotes independently', () => {
    existingAccount();
    const old = new MarketMaker(store, config, env);
    marks();
    store.setStateNumber('native_last_poll', now);
    old.tick();
    const otherStore = new CustodyStore(config.dbPath);
    try {
      expect(() => new MarketMaker(otherStore, config, env)).toThrow('active');
      now += 16000;
      const next = new MarketMaker(otherStore, config, env);
      expect(next.tick()).toBe('quoting');
      expect(() => old.tick()).toThrow('lease lost');
      old.stop();
      expect(exchange.book(pair).asks).toHaveLength(6);
      now += 14000;
      expect(exchange.book(pair).asks).toHaveLength(0);
      marks();
      expect(next.tick()).toBe('waiting');
      next.stop();
    } finally {
      otherStore.close();
    }
  });
});
