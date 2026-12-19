import { expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { limitFields, parseLimits, sameLimits } from './limits';

const catalog = [
  { symbol: 'USDC', name: 'USD Coin', tokenId: asTokenId(1), decimals: asTokenDecimals(6) },
  { symbol: 'WETH', name: 'Wrapped ETH', tokenId: asTokenId(2), decimals: asTokenDecimals(18) },
];
const previous = {
  maxRebalanceFeeBps: 50,
  usdCreditLimitMinor: 1200000n,
  tokenHardLimits: { 1: 1000000n, 2: 0n, 99: 200n },
};
const decimals = asTokenDecimals(6);

test('account limits round-trip without changing unknown lanes or rounding token caps', () => {
  const fields = limitFields(previous, catalog, decimals);
  expect(fields).toEqual({ usd: '1.2', feePercent: '0.5', tokens: { 1: '1', 2: '0' } });
  expect(sameLimits(parseLimits(fields, previous, catalog, decimals), previous)).toBe(true);
  fields.usd = '0';
  fields.tokens[1] = '';
  fields.tokens[2] = '0.000000000000000001';
  const next = parseLimits(fields, previous, catalog, decimals);
  expect(next).toEqual({ maxRebalanceFeeBps: 50, usdCreditLimitMinor: 0n, tokenHardLimits: { 2: 1n, 99: 200n } });
  expect(sameLimits(previous, next)).toBe(false);
  expect(previous.tokenHardLimits[1]).toBe(1000000n);
});

test('missing metadata, decimal commas and tiny fractions never silently raise credit', () => {
  const fields = limitFields(previous, catalog, decimals);
  for (const usd of ['', '1,5', '-1', '2e4', '0.0000001']) {
    expect(() => parseLimits({ ...fields, usd }, previous, catalog, decimals)).toThrow();
  }
  expect(() => parseLimits(fields, previous, catalog.slice(1), decimals)).toThrow();
  expect(() => parseLimits({ ...fields, tokens: { 1: '1.0000001' } }, previous, catalog, decimals)).toThrow();
});

test('per-hub defaults express 50k USD once across assets and a strict half-percent fee threshold', () => {
  const fields = { usd: '50000', feePercent: '0.50', tokens: {} };
  const initial = { usdCreditLimitMinor: null, maxRebalanceFeeBps: 50, tokenHardLimits: {} };
  expect(parseLimits(fields, initial, catalog, decimals)).toEqual({
    usdCreditLimitMinor: 50000000000n,
    tokenHardLimits: {},
    maxRebalanceFeeBps: 50,
  });
  for (const feePercent of ['', '1,0', '0.001', '-1', '100.01']) {
    expect(() => parseLimits({ ...fields, feePercent }, initial, catalog, decimals)).toThrow();
  }
  expect(parseLimits({ ...fields, feePercent: '0' }, initial, catalog, decimals).maxRebalanceFeeBps).toBe(0);
});
