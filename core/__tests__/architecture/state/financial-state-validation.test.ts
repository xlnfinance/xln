import { expect, test } from 'bun:test';

import { validateAccountFinancialMaps } from '../../../account/validation/financial-state-validation';

const HASH_A = `0x${'11'.repeat(32)}`;
const HASH_B = `0x${'22'.repeat(32)}`;
const HASH_C = `0x${'33'.repeat(32)}`;

const makeValidPull = (bindingOverrides: Record<string, unknown> = {}) => ({
  pullId: 'pull-1',
  tokenId: 1,
  amount: 100n,
  fullHash: HASH_A,
  partialRoot: HASH_B,
  deadline: 1700000000,
  createdHeight: 1,
  createdTimestamp: 1700000000,
  crossJurisdiction: {
    orderId: 'ord-1',
    routeHash: HASH_C,
    leg: 'source',
    ...bindingOverrides,
  },
});

const makeValidWithdrawal = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'wd-1',
  tokenId: 1,
  amount: 50n,
  requestedAt: 1700000000,
  direction: 'outgoing',
  status: 'pending',
  ...overrides,
});

test('validateAccountFinancialMaps accepts valid pulls and withdrawals', () => {
  expect(() =>
    validateAccountFinancialMaps(
      { locks: new Map(), pulls: new Map([['pull-1', makeValidPull()]]) },
      { pendingWithdrawals: new Map([['wd-1', makeValidWithdrawal()]]) },
      'acct',
    ),
  ).not.toThrow();
});

test('validateAccountFinancialMaps rejects array status coercion in pendingWithdrawals', () => {
  expect(() =>
    validateAccountFinancialMaps(
      { locks: new Map() },
      { pendingWithdrawals: new Map([['wd-1', makeValidWithdrawal({ status: ['pending'] })]]) },
      'acct',
    ),
  ).toThrow('status is invalid');
});

test('validateAccountFinancialMaps rejects object toString status coercion in pendingWithdrawals', () => {
  expect(() =>
    validateAccountFinancialMaps(
      { locks: new Map() },
      { pendingWithdrawals: new Map([['wd-1', makeValidWithdrawal({ status: { toString: () => 'approved' } })]]) },
      'acct',
    ),
  ).toThrow('status is invalid');
});

test('validateAccountFinancialMaps rejects unknown string withdrawal status', () => {
  expect(() =>
    validateAccountFinancialMaps(
      { locks: new Map() },
      { pendingWithdrawals: new Map([['wd-1', makeValidWithdrawal({ status: 'completed' })]]) },
      'acct',
    ),
  ).toThrow('status is invalid');
});
