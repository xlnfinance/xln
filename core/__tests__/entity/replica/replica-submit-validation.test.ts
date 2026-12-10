import assert from 'node:assert/strict';
import {
  validateEntityRegistryActionSubmitState,
  validateJSubmitState,
} from '../../../entity/replica/replica-submit-validation';
import { FinancialDataCorruptionError } from '../../../protocol/boundary/validation-primitives';

const HASH = '0x' + 'ab'.repeat(32);

const makeJSubmit = (overrides: Record<string, unknown> = {}) => ({
  jurisdictionName: 'eth-mainnet',
  batchHash: HASH,
  entityNonce: 0,
  batchGeneration: 1,
  submitAttempts: 1,
  lastSubmittedAt: 1700000000,
  ...overrides,
});

const makeRegistrySubmit = (overrides: Record<string, unknown> = {}) => ({
  jurisdictionName: 'eth-mainnet',
  actionHash: HASH,
  actionNonce: 1n,
  generation: 1,
  submitAttempts: 1,
  lastSubmittedAt: 1700000000,
  ...overrides,
});

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('accepts valid j-submit and registry-action submit state with result journal', () => {
  validateJSubmitState(
    makeJSubmit({
      resultFingerprints: { a1: 'fp-1', a2: 'fp-2' },
      resultFingerprintOrder: ['a1', 'a2'],
      lastResultAttemptId: 'a2',
      lastResultAt: 1700000001,
      lastResultOutcome: 'submitted',
      lastResultFingerprint: 'fp-2',
    }),
    'jSubmit',
  );
  validateEntityRegistryActionSubmitState(makeRegistrySubmit(), 'regSubmit');
});

run('rejects sparse resultFingerprintOrder array with holes', () => {
  const sparse: unknown[] = [];
  sparse[0] = 'a1';
  sparse[2] = 'a2';
  assert.throws(
    () =>
      validateJSubmitState(
        makeJSubmit({
          resultFingerprints: { a1: 'fp-1', a2: 'fp-2' },
          resultFingerprintOrder: sparse,
        }),
        'jSubmit',
      ),
    (err: unknown) =>
      err instanceof FinancialDataCorruptionError && /must not be sparse/.test(err.message),
  );
});

run('rejects empty-hole sparse array of length 1', () => {
  const sparse = new Array(1);
  assert.throws(
    () =>
      validateJSubmitState(
        makeJSubmit({
          resultFingerprints: {},
          resultFingerprintOrder: sparse,
        }),
        'jSubmit',
      ),
    (err: unknown) =>
      err instanceof FinancialDataCorruptionError && /must not be sparse/.test(err.message),
  );
});

run('rejects prototype-inherited key in resultFingerprintOrder (toString bypass)', () => {
  assert.throws(
    () =>
      validateJSubmitState(
        makeJSubmit({
          resultFingerprints: { a1: 'fp-1' },
          resultFingerprintOrder: ['toString'],
        }),
        'jSubmit',
      ),
    (err: unknown) =>
      err instanceof FinancialDataCorruptionError && /unknown toString/.test(err.message),
  );
});

run('rejects prototype-inherited constructor key in resultFingerprintOrder', () => {
  assert.throws(
    () =>
      validateEntityRegistryActionSubmitState(
        makeRegistrySubmit({
          resultFingerprints: { a1: 'fp-1' },
          resultFingerprintOrder: ['constructor'],
        }),
        'regSubmit',
      ),
    (err: unknown) =>
      err instanceof FinancialDataCorruptionError && /unknown constructor/.test(err.message),
  );
});

run('rejects prototype-inherited lastResultAttemptId lookup against resultFingerprints', () => {
  const protoFp = String(Object.prototype.toString);
  assert.throws(
    () =>
      validateJSubmitState(
        makeJSubmit({
          resultFingerprints: { a1: 'fp-1' },
          resultFingerprintOrder: ['a1'],
          lastResultAttemptId: 'toString',
          lastResultAt: 1700000001,
          lastResultOutcome: 'submitted',
          lastResultFingerprint: protoFp,
        }),
        'jSubmit',
      ),
    (err: unknown) =>
      err instanceof FinancialDataCorruptionError && /must match fingerprint journal/.test(err.message),
  );
});

run('rejects non-string coercible object in lastResultOutcome', () => {
  assert.throws(
    () =>
      validateJSubmitState(
        makeJSubmit({
          lastResultAttemptId: 'a1',
          lastResultAt: 1700000001,
          lastResultOutcome: { toString: () => 'submitted' },
          lastResultFingerprint: 'fp-1',
        }),
        'jSubmit',
      ),
    (err: unknown) =>
      err instanceof FinancialDataCorruptionError && /lastResultOutcome invalid/.test(err.message),
  );
});

run('rejects Symbol and null-prototype objects in lastResultOutcome without raw TypeError', () => {
  for (const bad of [Symbol('submitted'), Object.create(null)]) {
    assert.throws(
      () =>
        validateJSubmitState(
          makeJSubmit({
            lastResultAttemptId: 'a1',
            lastResultAt: 1700000001,
            lastResultOutcome: bad,
            lastResultFingerprint: 'fp-1',
          }),
          'jSubmit',
        ),
      (err: unknown) =>
        err instanceof FinancialDataCorruptionError && /lastResultOutcome invalid/.test(err.message),
    );
  }
});

run('rejects invalid actionNonce bounds in validateEntityRegistryActionSubmitState', () => {
  for (const badNonce of [0n, -1n, 1n << 256n]) {
    assert.throws(
      () => validateEntityRegistryActionSubmitState(makeRegistrySubmit({ actionNonce: badNonce }), 'regSubmit'),
      FinancialDataCorruptionError,
    );
  }
});

console.log(`ALL ${passed} TESTS PASSED`);
