import assert from 'node:assert/strict';
import {
  announcedRebalancePolicy,
  effectiveRebalanceTerms,
  worseRebalanceTerms,
} from '../../../account/config/term-notice';
import type { RebalanceFeePolicySnapshot, RebalanceFeeTerms } from '../../../types/finance/rebalance';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

const baseTerms: RebalanceFeeTerms & { noticePeriodSeconds: number } = {
  policyVersion: 1,
  baseFee: 100n,
  liquidityFeeBps: 50n,
  gasFee: 10n,
  updatedAt: 1_000_000,
  noticePeriodSeconds: 3600,
};

const baseSnapshot: RebalanceFeePolicySnapshot = {
  ...baseTerms,
  effectiveAt: 1_000_000,
};

test('effectiveRebalanceTerms rejects NaN/negative timestamps and prototype-inherited previous', () => {
  const pending: RebalanceFeePolicySnapshot = {
    ...baseTerms,
    policyVersion: 2,
    baseFee: 500n,
    effectiveAt: 5_000_000,
    previous: { ...baseTerms },
  };
  assert.throws(() => effectiveRebalanceTerms(pending, Number.NaN), { message: /^TERM_NOTICE_TIMESTAMP_INVALID$/ });
  assert.throws(() => effectiveRebalanceTerms(pending, -1), { message: /^TERM_NOTICE_TIMESTAMP_INVALID$/ });
  assert.throws(
    () => effectiveRebalanceTerms({ ...pending, effectiveAt: Number.NaN }, 2_000_000),
    { message: /^TERM_NOTICE_EFFECTIVE_AT_INVALID$/ },
  );
  const inherited = Object.assign(Object.create({ previous: baseTerms }), {
    ...baseTerms,
    effectiveAt: 5_000_000,
  }) as RebalanceFeePolicySnapshot;
  assert.equal(effectiveRebalanceTerms(inherited, 2_000_000), inherited);
  assert.equal(effectiveRebalanceTerms(pending, 2_000_000), pending.previous);
  assert.equal(effectiveRebalanceTerms(pending, 5_000_000), pending);
});

test('worseRebalanceTerms rejects non-bigint and negative fee components instead of returning false', () => {
  assert.throws(
    () => worseRebalanceTerms(baseTerms, { ...baseTerms, baseFee: undefined as unknown as bigint }),
    { message: /^TERM_NOTICE_NEXT_BASEFEE_INVALID$/ },
  );
  assert.throws(
    () => worseRebalanceTerms(baseTerms, { ...baseTerms, gasFee: -1n }),
    { message: /^TERM_NOTICE_NEXT_GASFEE_INVALID$/ },
  );
  assert.equal(worseRebalanceTerms(baseTerms, { ...baseTerms, baseFee: 101n }), true);
  assert.equal(worseRebalanceTerms(baseTerms, { ...baseTerms }), false);
});

test('announcedRebalancePolicy rejects invalid noticePeriodSeconds, bad updatedAt, and effectiveAt overflow', () => {
  assert.throws(
    () => announcedRebalancePolicy(baseSnapshot, { ...baseTerms, noticePeriodSeconds: 0 }),
    { message: /^TERM_NOTICE_PERIOD_INVALID$/ },
  );
  assert.throws(
    () => announcedRebalancePolicy(baseSnapshot, { ...baseTerms, updatedAt: Number.NaN }),
    { message: /^TERM_NOTICE_UPDATED_AT_INVALID$/ },
  );
  assert.throws(
    () =>
      announcedRebalancePolicy(baseSnapshot, {
        ...baseTerms,
        policyVersion: 2,
        baseFee: 200n,
        updatedAt: Number.MAX_SAFE_INTEGER,
      }),
    { message: /^TERM_NOTICE_EFFECTIVE_AT_OVERFLOW$/ },
  );
  const announced = announcedRebalancePolicy(baseSnapshot, {
    ...baseTerms,
    policyVersion: 2,
    baseFee: 200n,
    updatedAt: 2_000_000,
  });
  assert.ok(announced.previous !== undefined);
  assert.ok(announced.effectiveAt > 2_000_000);
});

console.log(`ALL_PASSED:${passed}`);
