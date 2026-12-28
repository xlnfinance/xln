import { asTokenDecimals } from '@xln/core/account/tx/units';
import { expect, test } from 'bun:test';
import { formatExactMoney, formatLimit, formatMoment, formatMoney, formatUsdLimit, parseAmount, parseLimitPrice, signableAmount } from './format';

test('only a blank swap limit permits an implied price', () => {
  for (const text of [null, '', '  ']) expect(parseLimitPrice(text)).toEqual({ kind: 'empty' });
  for (const text of ['0', '0.00', '.0', '0.00001', '-1', 'bad']) expect(parseLimitPrice(text)).toEqual({ kind: 'invalid' });
  expect(parseLimitPrice('0.0001')).toEqual({ kind: 'limit', ticks: 1n });
  expect(parseLimitPrice('2500')).toEqual({ kind: 'limit', ticks: 25_000_000n });
});

test('amount input never reinterprets a comma', () => {
  expect(parseAmount('1.5', asTokenDecimals(6))).toBe(1_500_000n);
  expect(() => parseAmount('1,5', asTokenDecimals(6))).toThrow('Enter a valid amount');
  expect(() => parseAmount('1,,2', asTokenDecimals(6))).toThrow('Enter a valid amount');
  expect(() => parseAmount('1,000', asTokenDecimals(6))).toThrow('Enter a valid amount');
});

test('limits round toward zero and keep precision below one whole token', () => {
  expect(formatLimit(94_999_995n, asTokenDecimals(6))).toBe('94.99');
  expect(formatLimit(15_990_401_119_712_116n, asTokenDecimals(18))).toBe('0.01599');
  expect(formatLimit(500_000n, asTokenDecimals(6))).toBe('0.50');
  expect(formatLimit(0n, asTokenDecimals(6))).toBe('0.00');
});

test('dollars that can be paid or received round down to the cent', () => {
  expect(formatUsdLimit(4.999995)).toBe('$4.99');
  expect(formatUsdLimit(9_904.999)).toBe('$9,904.99');
  for (const [exact, text] of [[0, '$0.00'], [0.29, '$0.29'], [1.1, '$1.10'], [94.99, '$94.99'], [50_000, '$50,000.00']] as const) expect(formatUsdLimit(exact)).toBe(text);
});

test('money below one whole token keeps its significant places', () => {
  expect(formatMoney(5_000_000_000_000_000n, asTokenDecimals(18))).toBe('0.005');
  expect(formatMoney(4_000n, asTokenDecimals(6))).toBe('0.004');
  expect(formatMoney(500_000n, asTokenDecimals(6))).toBe('0.50');
  expect(formatMoney(12_345_678n, asTokenDecimals(6))).toBe('12.35');
  expect(formatMoney(0n, asTokenDecimals(6))).toBe('0.00');
  expect(formatMoney(-5_000_000_000_000_000n, asTokenDecimals(18))).toBe('−0.005');
});

test('exact money preserves every sub-cent digit and keeps two cents for whole amounts', () => {
  expect(formatExactMoney(25_000_000n, asTokenDecimals(6))).toBe('25.00');
  expect(formatExactMoney(1_500_000n, asTokenDecimals(6))).toBe('1.50');
  expect(formatExactMoney(1_004_999n, asTokenDecimals(6))).toBe('1.004999');
  expect(formatExactMoney(0n, asTokenDecimals(6))).toBe('0.00');
});

test('a moment names its day unless it is today', () => {
  const today = new Date();
  today.setHours(14, 5);
  expect(formatMoment(today.getTime())).toBe('14:05');
  expect(formatMoment(new Date(2020, 9, 1, 0, 5).getTime())).toBe('Oct 1, 00:05');
});

test('an amount of a token with unconfirmed decimals cannot be signed', () => {
  // 5 USDC read with the placeholder 18 decimals would be 5,000,000,000,000 USDC.
  expect(signableAmount('5', { decimals: asTokenDecimals(18), verified: false })).toBeNull();
  expect(signableAmount('5', { decimals: asTokenDecimals(6), verified: true })).toBe(5_000_000n);
  for (const text of ['', '0', 'five']) expect(signableAmount(text, { decimals: asTokenDecimals(6), verified: true })).toBeNull();
});
