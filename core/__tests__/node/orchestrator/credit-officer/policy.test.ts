import assert from 'node:assert/strict';
import {
  CREDIT_POLICY,
  creditDifficulty,
  creditUsd,
  scoreCredit,
  type CreditFacts,
} from '../../../../node/orchestrator/credit-officer/policy';
import type { CreditRequest } from '../../../../node/orchestrator/credit-officer/proof';

const baseRequest = (overrides: Record<string, unknown> = {}): CreditRequest => ({
  tokenId: 1,
  amount: '10000000',
  ...overrides,
} as unknown as CreditRequest);

const baseFacts = (overrides: Record<string, unknown> = {}): CreditFacts => ({
  chainId: 31337,
  ageDays: 1,
  volumeUsd: 0n,
  repaid: 0,
  adverse: false,
  epochChanged: false,
  exposureUsd: 0n,
  ...overrides,
} as unknown as CreditFacts);

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('approves valid base-tier credit request on testnet', () => {
  const res = scoreCredit(baseRequest(), baseFacts(), 0n);
  assert.equal(res.approved, true);
  assert.equal(res.reason, null);
  assert.equal(res.limitUsd, CREDIT_POLICY.baseUsd);
  assert.equal(res.bits, CREDIT_POLICY.baseBits);
});

run('rejects negative exposureUsd and negative spentUsd cap bypasses', () => {
  assert.throws(
    () => scoreCredit(baseRequest({ amount: '400000000' }), baseFacts({ exposureUsd: -400_000_000n }), 0n),
    /CREDIT_FACTS_EXPOSURE_INVALID/,
  );
  assert.throws(
    () => scoreCredit(baseRequest({ amount: '400000000' }), baseFacts(), -400_000_000n),
    /CREDIT_SPENT_USD_INVALID/,
  );
});

run('rejects Infinity, NaN, negative, and fractional ageDays / repaid tier escalation', () => {
  for (const bad of [Number.POSITIVE_INFINITY, Number.NaN, -1, 7.5]) {
    assert.throws(
      () => scoreCredit(baseRequest(), baseFacts({ ageDays: bad, volumeUsd: 1_000_000_000n, repaid: 3 }), 0n),
      /CREDIT_FACTS_AGE_INVALID/,
    );
    assert.throws(
      () => scoreCredit(baseRequest(), baseFacts({ ageDays: 30, volumeUsd: 1_000_000_000n, repaid: bad }), 0n),
      /CREDIT_FACTS_REPAID_INVALID/,
    );
  }
});

run('rejects non-decimal, boolean, hex, and empty request.amount coercion', () => {
  for (const badAmount of [true, '', '0x10', ' 10 ', '-5', null, undefined]) {
    assert.throws(
      () => scoreCredit(baseRequest({ amount: badAmount }), baseFacts(), 0n),
      /CREDIT_AMOUNT_INVALID/,
    );
  }
});

run('rejects non-boolean adverse and epochChanged flags (falsy coercion)', () => {
  assert.throws(
    () => scoreCredit(baseRequest(), baseFacts({ adverse: undefined }), 0n),
    /CREDIT_FACTS_ADVERSE_INVALID/,
  );
  assert.throws(
    () => scoreCredit(baseRequest(), baseFacts({ epochChanged: 0 }), 0n),
    /CREDIT_FACTS_EPOCH_INVALID/,
  );
});

run('rejects non-bigint/non-positive inputs in creditUsd and creditDifficulty', () => {
  assert.throws(() => creditUsd(1, Number.NaN as unknown as bigint), /USD_RATE_UNAVAILABLE/);
  assert.throws(() => creditUsd(1, 0n), /USD_RATE_UNAVAILABLE/);
  assert.throws(() => creditDifficulty(0n), /CREDIT_USD_INVALID/);
  assert.throws(() => creditDifficulty(-1n), /CREDIT_USD_INVALID/);
  assert.throws(() => creditDifficulty('10' as unknown as bigint), /CREDIT_USD_INVALID/);
});

console.log(`ALL ${passed} TESTS PASSED`);
