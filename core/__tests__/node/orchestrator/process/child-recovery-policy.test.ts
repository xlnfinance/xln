import assert from 'node:assert/strict';
import {
  decideChildFailure,
  selectChildFailureReason,
  shouldCaptureUnexpectedChildExit,
} from '../../../../node/orchestrator/process/child-recovery-policy';

const obs = {
  role: 'hub' as const,
  name: 'hub-1',
  code: 1,
  signal: null,
  reason: 'DB_WRITE_FAILED',
};

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('triggers fail-stop on 3rd identical failure inside window', () => {
  const d1 = decideChildFailure({}, obs, 10_000);
  assert.equal(d1.action, 'recover');
  assert.equal(d1.count, 1);
  const d2 = decideChildFailure(d1.counts, obs, 20_000);
  assert.equal(d2.action, 'recover');
  assert.equal(d2.count, 2);
  const d3 = decideChildFailure(d2.counts, obs, 30_000);
  assert.equal(d3.action, 'fail-stop');
  assert.equal(d3.count, 3);
});

run('rejects NaN, Infinity, and negative nowMs instead of wiping failure history', () => {
  const d1 = decideChildFailure({}, obs, 10_000);
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    assert.throws(
      () => decideChildFailure(d1.counts, obs, badNow),
      /CHILD_RECOVERY_INVALID_NOW_MS/,
    );
  }
});

run('drops future, NaN, and sparse timestamps from failure history', () => {
  const d1 = decideChildFailure({}, obs, 10_000);
  const sparseTimes: number[] = [];
  sparseTimes[0] = 10_000;
  sparseTimes[2] = Number.NaN;
  sparseTimes[3] = 999_999_999;
  const d2 = decideChildFailure({ [d1.fingerprint]: sparseTimes }, obs, 20_000);
  assert.equal(d2.count, 2);
  assert.deepEqual(d2.counts[d1.fingerprint], [10_000, 20_000]);
});

run('handles non-string observation.reason and Symbol code/signal without raw TypeError', () => {
  const badObs = {
    role: 'hub' as const,
    name: 'hub-1',
    code: Symbol('code') as unknown as number,
    signal: Object.create(null) as unknown as NodeJS.Signals,
    reason: undefined as unknown as string,
  };
  const d = decideChildFailure({}, badObs, 10_000);
  assert.equal(d.reasonCode, 'UNREPORTED_CHILD_FAILURE');
  assert.equal(d.action, 'recover');
});

run('shouldCaptureUnexpectedChildExit enforces strict booleans (no truthy string coercion)', () => {
  assert.equal(shouldCaptureUnexpectedChildExit(false, false, true), true);
  assert.equal(shouldCaptureUnexpectedChildExit('false' as unknown as boolean, false, true), false);
  assert.equal(shouldCaptureUnexpectedChildExit(false, 'false' as unknown as boolean, true), false);
  assert.equal(shouldCaptureUnexpectedChildExit(false, false, 'true' as unknown as boolean), false);
});

run('selectChildFailureReason tolerates sparse arrays and non-string entries without throwing', () => {
  const sparse: unknown[] = [];
  sparse[0] = 123;
  sparse[2] = 'FATAL_ERROR_CODE something broke';
  const picked = selectChildFailureReason(
    sparse as string[],
    [null as unknown as string],
    'DEFAULT_REASON',
    null,
  );
  assert.equal(picked, 'FATAL_ERROR_CODE something broke');
});

console.log(`ALL ${passed} TESTS PASSED`);
