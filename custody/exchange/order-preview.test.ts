import { expect, test } from 'bun:test';
// @ts-expect-error The exchange page is plain browser JavaScript without type declarations.
import { pairFor, preview, readBook, shortfall } from '../static/market.js';
// @ts-expect-error The delivery page is plain browser JavaScript without type declarations.
import { withdrawalSource } from '../static/delivery/delivery.js';

const config = {
  feeBps: 10,
  assets: [
    { symbol: 'BTC', decimals: 8 },
    { symbol: 'USDC', decimals: 6 },
  ],
  markets: [
    {
      id: 'BTC-USDC',
      base: 'BTC',
      quote: 'USDC',
      enabled: true,
      phase: 'full',
      minNotional: '0',
      tick: '0.1',
      lot: '0.0001',
    },
  ],
};
const pair = pairFor(config, 'BTC-USDC');

const holding = (btc: string, usdc = '10000000') => ({
  portfolio: [
    { symbol: 'BTC', available: btc },
    { symbol: 'USDC', available: usdc },
  ],
});

test('withdrawal starts from available direct funds and keeps an explicit choice only for its owner', () => {
  const choices = config.assets.map(row => ({ ...row, rail: row.symbol === 'BTC' ? 'native' : 'xln' }));
  const sources = choices.map(row => row.symbol);
  const customer = (btc: string, usdc: string) => ({
    runtimeId: 'alice',
    delivery: { entityId: 'wallet' },
    ...holding(btc, usdc),
  });
  const both = customer('0.00000001', '0.000001');
  const chosen = { owner: 'xln.delivery.alice.wallet', symbol: 'BTC' };
  expect(withdrawalSource(choices, sources, customer('0', '10'))).toBe('USDC');
  expect(withdrawalSource(choices, sources, customer('0.1', '0'))).toBe('BTC');
  expect(withdrawalSource(choices, sources, customer('0', '0'))).toBe('BTC');
  expect(withdrawalSource(choices, sources, both)).toBe('USDC');
  expect(withdrawalSource(choices, sources, both, chosen)).toBe('BTC');
  expect(withdrawalSource(choices, sources, customer('0', '10'), chosen)).toBe('BTC');
  expect(withdrawalSource(choices, sources, { ...both, runtimeId: 'bob' }, chosen)).toBe('USDC');
  expect(withdrawalSource(choices, sources, { ...both, delivery: { entityId: 'second' } }, chosen)).toBe('USDC');
  expect(withdrawalSource(choices, ['USDC'], both, chosen)).toBe('USDC');
  expect(withdrawalSource(choices, [], both, chosen)).toBe('');
});

const book = readBook(
  { asks: [{ price: '50000', amount: '200' }], bids: [{ price: '49000', amount: '200' }], trades: [] },
  pair,
);
const sellable = (btc: string, amount: string): string | undefined =>
  preview(pair, book, { side: 'buy', quick: true, amount, slippage: '50' }, holding(btc)).rows.find(
    (row: string[]) => row[0] === 'Sellable after this buy',
  )?.[1];

test('a buy shows what can be sold afterwards when its fee leaves less than whole steps', () => {
  expect(sellable('0', '0.0001')).toBe('0 BTC of 0.0000999 BTC · sold in steps of 0.0001 BTC');
  expect(sellable('0', '0.9999')).toBe('0.9989 BTC of 0.9989001 BTC · sold in steps of 0.0001 BTC');
  expect(sellable('0.00005', '0.0003')).toBe('0.0003 BTC of 0.0003497 BTC · sold in steps of 0.0001 BTC');
  expect(sellable('0', '150.0001')).toBe('149.85 BTC of 149.8500999 BTC · sold in steps of 0.0001 BTC');
  expect(sellable('0', '0.5')).toBeUndefined();
});

test('a sell that the balance does not cover names the whole steps or the exact shortfall', () => {
  expect(shortfall(pair, 'sell', '0')).toBe('Insufficient available BTC.');
  expect(shortfall(pair, 'sell', '0.0000999')).toBe(
    'You hold 0.0000999 BTC, 0.0000001 BTC short of one order step of 0.0001 BTC.',
  );
  expect(shortfall(pair, 'sell', '0.0001')).toBe('You can sell up to 0.0001 BTC, in steps of 0.0001 BTC.');
  expect(shortfall(pair, 'sell', '0.00034567')).toBe('You can sell up to 0.0003 BTC, in steps of 0.0001 BTC.');
  expect(shortfall(pair, 'sell', '1234.56789')).toBe('You can sell up to 1,234.5678 BTC, in steps of 0.0001 BTC.');
  expect(shortfall(pair, 'buy', '3')).toBe('Insufficient available USDC.');
  const sell = (btc: string, amount: string) => () =>
    preview(pair, book, { side: 'sell', quick: true, amount, slippage: '50' }, holding(btc));
  expect(sell('0.0000999', '0.0000999')).toThrow(
    'You hold 0.0000999 BTC, 0.0000001 BTC short of one order step of 0.0001 BTC.',
  );
  expect(sell('0.0002', '0.00015')).toThrow('Use multiples of 0.0001 BTC.');
  expect(sell('0', '0.00015')).toThrow('Use multiples of 0.0001 BTC.');
});
