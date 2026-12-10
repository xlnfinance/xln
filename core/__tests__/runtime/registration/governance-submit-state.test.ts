import assert from 'node:assert/strict';
import {
  assertGovernanceResultRuntimeTxAuthorized,
  markLocalGovernanceResultRuntimeTx,
} from '../../../runtime/registration/governance-submit-state';

const makeTx = () => ({
  type: 'recordGovernanceJSubmitResult' as const,
  data: {
    entityId: 'e1',
    signerId: 's1',
    jurisdictionName: 'eth',
    proposalHash: '0x' + '11'.repeat(32),
    payloadHash: '0x' + '22'.repeat(32),
    attemptId: '0x' + '33'.repeat(32),
    attemptNumber: 1,
    attemptedAt: 1000,
    outcome: 'submitted' as const,
  },
});

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('allows locally marked recordGovernanceJSubmitResult', () => {
  const tx = markLocalGovernanceResultRuntimeTx(makeTx());
  assertGovernanceResultRuntimeTxAuthorized(tx, false);
});

run('allows unmarked tx only when replay is strictly true', () => {
  assertGovernanceResultRuntimeTxAuthorized(makeTx(), true);
});

run('rejects external unmarked tx when replay is false', () => {
  assert.throws(
    () => assertGovernanceResultRuntimeTxAuthorized(makeTx(), false),
    /GOVERNANCE_SUBMIT_RESULT_EXTERNAL_INGRESS_REJECTED/,
  );
});

run('rejects Symbol.for capability forgery', () => {
  const forged = makeTx() as Record<PropertyKey, unknown>;
  forged[Symbol.for('xln.runtime.governance-submit-result.local')] = true;
  assert.throws(
    () => assertGovernanceResultRuntimeTxAuthorized(forged as never, false),
    /GOVERNANCE_SUBMIT_RESULT_EXTERNAL_INGRESS_REJECTED/,
  );
});

run('rejects prototype-chain capability spoofing via Object.create', () => {
  const local = markLocalGovernanceResultRuntimeTx(makeTx());
  const spoofed = Object.create(local);
  assert.throws(
    () => assertGovernanceResultRuntimeTxAuthorized(spoofed, false),
    /GOVERNANCE_SUBMIT_RESULT_EXTERNAL_INGRESS_REJECTED/,
  );
});

run('rejects truthy non-boolean replay coercion', () => {
  for (const badReplay of ['false', 'true', 1, {}, []]) {
    assert.throws(
      () => assertGovernanceResultRuntimeTxAuthorized(makeTx(), badReplay as never),
      /GOVERNANCE_SUBMIT_RESULT_EXTERNAL_INGRESS_REJECTED/,
    );
  }
});

run('fails closed on null and non-object tx without raw TypeError', () => {
  for (const badTx of [null, undefined, 'recordGovernanceJSubmitResult', 42]) {
    assert.throws(
      () => assertGovernanceResultRuntimeTxAuthorized(badTx as never, false),
      /GOVERNANCE_SUBMIT_RESULT_EXTERNAL_INGRESS_REJECTED/,
    );
  }
});

console.log(`ALL PASSED: ${passed}/${passed} passed, 0 failed`);
