import assert from 'node:assert/strict';
import {
  assertJSubmitRuntimeTxAuthorized,
  markLocalJSubmitRuntimeTx,
} from '../../../runtime/j-submit/j-submit-state';

const makeTx = (type: 'retryJSubmit' | 'recordJSubmitResult' | 'recordJPreparedTransaction' | 'replaceJPreparedTransaction' = 'retryJSubmit') => ({
  type,
  data: {},
}) as never;

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('allows locally marked j-submit runtime txs', () => {
  for (const type of ['retryJSubmit', 'recordJSubmitResult', 'recordJPreparedTransaction', 'replaceJPreparedTransaction'] as const) {
    const tx = markLocalJSubmitRuntimeTx(makeTx(type));
    assertJSubmitRuntimeTxAuthorized(tx, false);
  }
});

run('allows unmarked tx only when replay is strictly true', () => {
  assertJSubmitRuntimeTxAuthorized(makeTx('recordJPreparedTransaction'), true);
});

run('rejects external unmarked tx when replay is false', () => {
  assert.throws(
    () => assertJSubmitRuntimeTxAuthorized(makeTx('retryJSubmit'), false),
    /J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED/,
  );
});

run('rejects Symbol.for capability forgery', () => {
  const forged = makeTx('recordJSubmitResult') as Record<PropertyKey, unknown>;
  forged[Symbol.for('xln.runtime.j-submit.local')] = true;
  assert.throws(
    () => assertJSubmitRuntimeTxAuthorized(forged as never, false),
    /J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED/,
  );
});

run('rejects prototype-chain capability spoofing via Object.create', () => {
  const local = markLocalJSubmitRuntimeTx(makeTx('replaceJPreparedTransaction'));
  const spoofed = Object.create(local);
  assert.throws(
    () => assertJSubmitRuntimeTxAuthorized(spoofed, false),
    /J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED/,
  );
});

run('rejects truthy non-boolean replay coercion', () => {
  for (const badReplay of ['false', 'true', 1, {}, []]) {
    assert.throws(
      () => assertJSubmitRuntimeTxAuthorized(makeTx('retryJSubmit'), badReplay as never),
      /J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED/,
    );
  }
});

run('fails closed on null and non-object runtimeTx without raw TypeError', () => {
  for (const badTx of [null, undefined, 'retryJSubmit', 123]) {
    assert.throws(
      () => assertJSubmitRuntimeTxAuthorized(badTx as never, false),
      /J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED/,
    );
  }
});

console.log(`ALL PASSED: ${passed}/${passed} passed, 0 failed`);
