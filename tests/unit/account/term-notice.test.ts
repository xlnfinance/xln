import test from 'node:test';
import assert from 'node:assert/strict';
import {
  announcedRebalancePolicy,
  effectiveRebalanceTerms,
  worseRebalanceTerms,
} from '../../../core/account/config/term-notice';

const baseTerms = {
  policyVersion: 1,
  baseFee: 100n,
  liquidityFeeBps: 50,
  gasFee: 10n,
  updatedAt: 1_000_000,
  noticePeriodSeconds: 86_400,
};

test('effectiveRebalanceTerms rejects non-finite/negative timestamps instead of bypassing previous terms', () => {
  const current = announcedRebalancePolicy(undefined, baseTerms);
  const raised = announcedRebalancePolicy(current, {
    ...baseTerms,
    policyVersion: 2,
    baseFee: 500n,
    updatedAt: 2_000_000,
  });
  assert.throws(() => effectiveRebalanceTerms(raised, Number.NaN), /TERM_NOTICE_TIMESTAMP_INVALID/);
  assert.throws(() => effectiveRebalanceTerms(raised, -1), /TERM_NOTICE_TIMESTAMP_INVALID/);
  assert.throws(() => effectiveRebalanceTerms(raised, Number.POSITIVE_INFINITY), /TERM_NOTICE_TIMESTAMP_INVALID/);
});

test('announcedRebalancePolicy rejects NaN updatedAt and invalid noticePeriodSeconds', () => {
  const current = announcedRebalancePolicy(undefined, baseTerms);
  assert.throws(
    () => announcedRebalancePolicy(current, { ...baseTerms, policyVersion: 2, baseFee: 500n, updatedAt: Number.NaN }),
    /TERM_NOTICE_UPDATED_AT_INVALID/,
  );
  assert.throws(
    () => announcedRebalancePolicy(current, { ...baseTerms, policyVersion: 2, noticePeriodSeconds: Number.NaN }),
    /TERM_NOTICE_PERIOD_INVALID/,
  );
  assert.throws(
    () => announcedRebalancePolicy(current, { ...baseTerms, policyVersion: 2, noticePeriodSeconds: 0 }),
    /TERM_NOTICE_PERIOD_INVALID/,
  );
  assert.throws(
    () => announcedRebalancePolicy(current, { ...baseTerms, policyVersion: 2, noticePeriodSeconds: -60 }),
    /TERM_NOTICE_PERIOD_INVALID/,
  );
});

test('worseRebalanceTerms rejects NaN liquidityFeeBps or non-bigint fees', () => {
  assert.throws(
    () => worseRebalanceTerms(baseTerms, { ...baseTerms, liquidityFeeBps: Number.NaN }),
    /TERM_NOTICE_TERMS_INVALID/,
  );
  assert.throws(
    () => worseRebalanceTerms(baseTerms, { ...baseTerms, baseFee: 500 as unknown as bigint }),
    /TERM_NOTICE_TERMS_INVALID/,
  );
});

test('valid adverse change enforces notice period and resolves previous terms before effectiveAt', () => {
  const current = announcedRebalancePolicy(undefined, baseTerms);
  const raised = announcedRebalancePolicy(current, {
    ...baseTerms,
    policyVersion: 2,
    baseFee: 500n,
    updatedAt: 2_000_000,
  });
  assert.ok(raised.effectiveAt > 2_000_000);
  assert.equal(effectiveRebalanceTerms(raised, 2_000_001).baseFee, 100n);
  assert.equal(effectiveRebalanceTerms(raised, raised.effectiveAt).baseFee, 500n);
});
