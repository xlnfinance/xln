import { Database } from 'bun:sqlite';
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from './bridge-api';
import { bridgeConfig } from './bridge-config';
import type { OrderInput } from '../exchange/exchange';
import { operate } from '../operator';
import { CustodyStore } from '../store';
import { fundLedger } from '../tests/fund-ledger';
import { Listing } from './listing';
import { getAsset, getMarket } from './markets';

afterEach(() => {
  setSystemTime();
});

const signed = ['--by', 'alice', '--note', 'launch plan'];
const sell: OrderInput = {
  market: 'BTC-USDC',
  side: 'sell',
  amount: '0.001',
  price: '50000',
  clientOrderId: 'launch-order',
  timeInForce: 'GTC',
  postOnly: false,
};

test('a market opens phase by phase, refuses mistakes, and delisting returns every hold', () => {
  const store = new CustodyStore(':memory:');
  const bridge = new Bridge(
    store,
    bridgeConfig({ BRIDGE_NATIVE_SOCKET: '/tmp/unused', BRIDGE_NATIVE_ASSETS: 'BTC' }),
    'http://localhost/',
  );
  const phase = (value: string, ...more: string[]) =>
    operate(bridge.rails, ['set', 'BTC-USDC', 'phase=' + value, ...signed, ...more]);
  const place = (change: Partial<OrderInput> = {}) =>
    bridge.exchange.place('maker', { ...sell, clientOrderId: crypto.randomUUID(), ...change });
  fundLedger(store, 'maker', 10001, 3_000_000n);
  fundLedger(store, 'taker', 1, 1_000_000_000n);
  try {
    expect(() => place()).toThrow('MARKET_NOT_OPEN');
    expect(() => operate(bridge.rails, ['set', 'BTC-USDC', 'phase=full'])).toThrow('Usage');
    expect(() => phase('open')).toThrow('INVALID_PHASE');
    phase('full', '--at', new Date(Date.now() + 60_000).toISOString());
    expect(() => place()).toThrow('MARKET_NOT_OPEN');
    phase('post');
    expect(() => place()).toThrow('MARKET_POST_ONLY');
    const resting = place({ postOnly: true });
    phase('limit');
    expect(() => place({ timeInForce: 'FOK' })).toThrow('MARKET_LIMIT_ONLY');
    phase('full');
    expect(() => place({ amount: '0.0001', price: '100' })).toThrow('ORDER_BELOW_MINIMUM');
    // A typed 56,000 instead of 50,000 is more than 10% worse than the best ask.
    const typo = { ...sell, side: 'buy', price: '56000' } as const;
    expect(() => bridge.exchange.place('taker', typo)).toThrow('PRICE_OUTSIDE_BAND');
    for (let i = 1; i < 200; i++) place({ price: '60000', amount: '0.0001' });
    expect(() => place({ price: '60000', amount: '0.0001' })).toThrow('TOO_MANY_OPEN_ORDERS');
    phase('cancel');
    expect(() => place()).toThrow('MARKET_CANCEL_ONLY');
    expect(bridge.exchange.cancel('maker', resting.id).status).toBe('cancelled');
    phase('delisted');
    expect(bridge.exchange.sweep()).toBe(199);
    expect(bridge.exchange.sweep()).toBe(0);
    expect(store.getBalanceAmount('maker', 10001)).toBe(3_000_000n);
    // Reopening before the next sweep must not revive an order that the delisting ended.
    phase('full');
    const old = place();
    phase('delisted');
    phase('full');
    const buy = bridge.exchange.place('taker', { ...sell, side: 'buy' });
    expect(buy.status).toBe('open');
    expect(bridge.exchange.cancel('maker', old.id).status).toBe('cancelled');
    expect(store.getBalanceAmount('maker', 10001)).toBe(3_000_000n);
    phase('delisted');
    bridge.exchange.sweep();
    expect(store.getBalanceAmount('taker', 1)).toBe(1_000_000_000n);
    expect(operate(bridge.rails, ['show', 'BTC-USDC'])).toMatchObject([{ rule: { phase: 'delisted' } }]);
  } finally {
    store.close();
  }
});

test('a delisting ends exactly the orders placed before it, whatever the clocks say', () => {
  const store = new CustodyStore(':memory:');
  const bridge = new Bridge(
    store,
    bridgeConfig({ BRIDGE_NATIVE_SOCKET: '/tmp/unused', BRIDGE_NATIVE_ASSETS: 'BTC' }),
    'http://localhost/',
  );
  const phase = (value: string) => operate(bridge.rails, ['set', 'BTC-USDC', 'phase=' + value, ...signed]);
  const place = () => bridge.exchange.place('maker', { ...sell, clientOrderId: crypto.randomUUID() });
  const status = (id: string) => bridge.exchange.account('maker').orders.find(order => order.id === id)?.status;
  fundLedger(store, 'maker', 10001, 3_000_000n);
  try {
    const start = Date.now();
    setSystemTime(start);
    phase('full');
    setSystemTime(start + 5);
    const before = place();
    // The operator command runs in another process and may carry an earlier time than the last order.
    setSystemTime(start);
    phase('delisted');
    phase('full');
    const after = place();
    expect([status(before.id), status(after.id)]).toEqual(['cancelled', 'open']);
    expect(bridge.exchange.sweep()).toBe(0);
    expect(status(after.id)).toBe('open');
  } finally {
    store.close();
  }
});

test('an operator edit cannot write back an older rule over a pause made meanwhile', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-listing-'));
  const store = new CustodyStore(join(root, 'custody.db'));
  const other = new Database(join(root, 'custody.db'), { strict: true });
  const btc = getAsset('BTC');
  const service = new Listing(store.db, false);
  const operator = new Listing(other, false);
  const now = Date.now;
  let pausing = true;
  const pause = () => service.change('BTC', { withdrawals: false }, { actor: 'rails', note: 'contradiction' });
  try {
    store.db.run('PRAGMA busy_timeout=0');
    // The clock is read between the old rule and the new row: the service tries to pause in that very moment.
    Date.now = () => {
      if (pausing) {
        pausing = false;
        expect(pause).toThrow('database is locked');
      }
      return now();
    };
    operator.change('BTC', { minDeposit: '0.001' }, { actor: 'operator', note: 'raise the minimum' });
    Date.now = now;
    pause();
    expect(operator.asset(btc)).toMatchObject({ minDeposit: '0.001', withdrawals: false });
    operator.change('BTC', { minDeposit: '0.002' }, { actor: 'operator', note: 'raise it again' });
    expect(service.asset(btc)).toMatchObject({ minDeposit: '0.002', withdrawals: false });
  } finally {
    Date.now = now;
    other.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a scheduled change builds on the rule in force at its start, and a later stop still wins', () => {
  const store = new CustodyStore(':memory:');
  const listing = new Listing(store.db, false);
  const market = getMarket('BTC-USDC');
  const hour = 3_600_000;
  const now = Date.now();
  const at = (hours: number) => ({ actor: 'operator', note: 'launch plan', starts: now + hours * hour });
  listing.change(market.id, { phase: 'post', minNotional: '10', bandBps: 500 }, at(1));
  listing.change(market.id, { phase: 'limit' }, at(2));
  expect(listing.market(market, now + 2 * hour)).toEqual({ phase: 'limit', minNotional: '10', bandBps: 500 });
  listing.change(market.id, { phase: 'cancel' }, { actor: 'operator', note: 'incident' });
  expect(listing.market(market, now + 3 * hour)).toEqual({ phase: 'cancel', minNotional: '1', bandBps: 1000 });
  store.close();
});

test('a limit that nothing enforces is refused', () => {
  const store = new CustodyStore(':memory:');
  const listing = new Listing(store.db, false);
  for (const patch of [{ minWithdrawal: '5' }, { withdrawalFee: '1' }, { dailyWithdrawal: '100' }])
    expect(() => listing.change('USDC', patch, { actor: 'test', note: 'limit' })).toThrow('XLN_LIMIT_UNSUPPORTED');
  store.close();
});
