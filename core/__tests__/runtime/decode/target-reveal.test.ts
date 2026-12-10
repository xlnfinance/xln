import assert from 'node:assert/strict';
import { validateTargetRevealData } from '../../../runtime/decode/target-reveal';

const WORD = '0x' + 'ab'.repeat(32);
const ADDR = '0x' + '11'.repeat(20);

const makeValid = (overrides: Record<string, unknown> = {}) => ({
  revealHash: WORD,
  signerId: ADDR,
  registration: {
    counterpartyEntity: WORD,
    targetRole: true,
    fullHash: WORD,
    partialRoot: WORD,
    witness: {
      fillRatio: 100,
      fullSecret: WORD,
      reveals: [WORD, WORD, WORD, WORD],
    },
  },
  ...overrides,
});

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('accepts valid target reveal data with valid runtimeSubmitAttempt', () => {
  validateTargetRevealData(
    makeValid({
      hankoSignature: '0x1234',
      runtimeSubmitAttempt: {
        attemptId: WORD,
        attemptNumber: 1,
        attemptedAt: 1000,
        eligibleAt: 2000,
      },
    }),
    'TR',
  );
});

run('rejects malformed, negative, NaN, Infinity, or extra-key runtimeSubmitAttempt', () => {
  const badAttempts = [
    null,
    'bad',
    123,
    {},
    { attemptId: '', attemptNumber: 1, attemptedAt: 0, eligibleAt: 0 },
    { attemptId: WORD, attemptNumber: 0, attemptedAt: 0, eligibleAt: 0 },
    { attemptId: WORD, attemptNumber: Number.NaN, attemptedAt: 0, eligibleAt: 0 },
    { attemptId: WORD, attemptNumber: Number.POSITIVE_INFINITY, attemptedAt: 0, eligibleAt: 0 },
    { attemptId: WORD, attemptNumber: 1, attemptedAt: -1, eligibleAt: 0 },
    { attemptId: WORD, attemptNumber: 1, attemptedAt: 0, eligibleAt: 0, polluted: true },
  ];
  for (const bad of badAttempts) {
    assert.throws(
      () => validateTargetRevealData(makeValid({ runtimeSubmitAttempt: bad }), 'TR'),
      /TR_ATTEMPT/,
    );
  }
});

run('rejects oversized hankoSignature hex string', () => {
  const oversized = '0x' + 'aa'.repeat(262_145);
  assert.throws(
    () => validateTargetRevealData(makeValid({ hankoSignature: oversized }), 'TR'),
    /TR_HANKO/,
  );
});

run('rejects sparse witness.reveals array', () => {
  const sparse = new Array(4);
  sparse[0] = WORD;
  const payload = makeValid();
  (payload.registration.witness as { reveals: unknown }).reveals = sparse;
  assert.throws(() => validateTargetRevealData(payload, 'TR'), /TR_REVEAL/);
});

console.log(`ALL PASSED: ${passed}/${passed} passed, 0 failed`);
