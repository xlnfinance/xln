import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import type { AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { asTokenId } from '@xln/core/protocol/units';
import { CreditLimitForm } from './CreditLimitForm';
import { configuredLimits, isCreditPolicyChangedSinceOpen } from './CreditPolicy';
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

test('CreditPolicy baseline detects background fee, hard-limit, and maxQuoteAgeMs changes', () => {
  const entityId = '0x' + '11'.repeat(32);
  const counterpartyId = '0x' + '22'.repeat(32);
  const makeEval = (overrides: Partial<AccountCreditorEvaluation> = {}): AccountCreditorEvaluation => ({
    entityId,
    counterpartyId,
    evaluatedAt: 1_000,
    status: 'ok',
    reduceOnly: false,
    usdCreditLimitMinor: 1_000_000_000n,
    usdUsedMinor: 0n,
    usdRemainingMinor: 1_000_000_000n,
    maxQuoteAgeMs: 300_000,
    maxRebalanceFeeBps: 50,
    policyFingerprint: 'v1|usd=1000000000|age=300000|fee=50|ts=1000|caps=1:500000000',
    tokens: [
      {
        tokenId: 1,
        debtMinor: 0n,
        peerCreditLimitMinor: 1_000_000_000n,
        hardLimitMinor: 500_000_000n,
        usdMinor: 0n,
        quoteStatus: 'usd_anchor',
        quoteUpdatedAt: null,
      },
    ],
    ...overrides,
  });
  const p0 = makeEval();
  const baseline = {
    entityId: p0.entityId,
    counterpartyId: p0.counterpartyId,
    maxQuoteAgeMs: p0.maxQuoteAgeMs,
    policyFingerprint: p0.policyFingerprint,
    limits: configuredLimits(p0),
  };
  expect(isCreditPolicyChangedSinceOpen(baseline, p0, entityId, counterpartyId)).toBe(false);
  expect(isCreditPolicyChangedSinceOpen(baseline, makeEval({ maxRebalanceFeeBps: 0 }), entityId, counterpartyId)).toBe(true);
  expect(isCreditPolicyChangedSinceOpen(baseline, makeEval({ maxQuoteAgeMs: 60_000 }), entityId, counterpartyId)).toBe(true);
  const firstToken = p0.tokens[0];
  if (!firstToken) throw new Error('TEST_TOKEN_MISSING');
  expect(
    isCreditPolicyChangedSinceOpen(
      baseline,
      makeEval({
        tokens: [{ ...firstToken, hardLimitMinor: 200_000_000n }],
      }),
      entityId,
      counterpartyId,
    ),
  ).toBe(true);
  expect(isCreditPolicyChangedSinceOpen(baseline, makeEval({ policyFingerprint: 'v1|usd=0|age=300000|fee=50|ts=1001|caps=1:500000000' }), entityId, counterpartyId)).toBe(true);
  expect(isCreditPolicyChangedSinceOpen(baseline, p0, '0x' + '33'.repeat(32), counterpartyId)).toBe(true);
});

test('CreditLimitForm shows stale alert and disables editing when changed prop is true', () => {
  const staleHtml = renderToStaticMarkup(
    createElement(CreditLimitForm, {
      limits: previous,
      decimals,
      catalog,
      disabled: false,
      changed: true,
      canRefresh: false,
      onClose: () => {},
      onSave: async () => {},
    }),
  );
  expect(staleHtml).toContain('Limits changed. Reopen to review.');
  expect(staleHtml).toContain('role="alert"');
  expect(staleHtml).toContain('aria-label="Account limit in USD"');
  expect(staleHtml).toContain('disabled=""');

  const freshHtml = renderToStaticMarkup(
    createElement(CreditLimitForm, {
      limits: previous,
      decimals,
      catalog,
      disabled: false,
      changed: false,
      canRefresh: false,
      onClose: () => {},
      onSave: async () => {},
    }),
  );
  expect(freshHtml).not.toContain('Limits changed. Reopen to review.');
});
