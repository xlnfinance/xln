import { expect, test } from 'bun:test';
import { Bridge } from './bridge-api';
import { bridgeConfig } from './bridge-config';
import type { OrderInput } from '../exchange/exchange';
import { operate } from '../operator';
import { CustodyStore } from '../store';
import { fundLedger } from '../tests/fund-ledger';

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
