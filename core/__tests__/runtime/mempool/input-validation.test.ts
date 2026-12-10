import assert from 'node:assert/strict';
import {
  runtimeInputRequiresOutboxCapacity,
  runtimeJInputFramePrefixLength,
  validateRuntimeInputShapeAndLimits,
} from '../../../runtime/mempool/input-validation';

const reject = (message: string): never => {
  throw new Error(`REJECTED:${message}`);
};

const mockEnv = {
  state: {
    jReplicas: new Map([['eth', {}]]),
  },
} as never;

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('accepts valid runtimeInput with dense arrays and valid jInput', () => {
  validateRuntimeInputShapeAndLimits(
    mockEnv,
    {
      runtimeTxs: [],
      entityInputs: [],
      jInputs: [{ jurisdictionName: 'eth', jTxs: [] }],
    } as never,
    reject,
  );
});

run('rejects array-coerced, Symbol, and null-proto jurisdictionName cleanly via reject', () => {
  for (const badName of [['eth'], Symbol('eth'), Object.create(null), 123, '']) {
    assert.throws(
      () => validateRuntimeInputShapeAndLimits(
        mockEnv,
        {
          runtimeTxs: [],
          entityInputs: [],
          jInputs: [{ jurisdictionName: badName, jTxs: [] }],
        } as never,
        reject,
      ),
      /REJECTED:Invalid J jurisdiction at index 0/,
    );
  }
});

run('rejects sparse runtimeTxs, entityInputs, jInputs, and jTxs arrays', () => {
  const sparse = new Array(2);
  assert.throws(
    () => validateRuntimeInputShapeAndLimits(mockEnv, { runtimeTxs: sparse, entityInputs: [] } as never, reject),
    /REJECTED:Invalid runtimeTxs/,
  );
  assert.throws(
    () => validateRuntimeInputShapeAndLimits(mockEnv, { runtimeTxs: [], entityInputs: sparse } as never, reject),
    /REJECTED:Invalid entityInputs/,
  );
  assert.throws(
    () => validateRuntimeInputShapeAndLimits(mockEnv, { runtimeTxs: [], entityInputs: [], jInputs: sparse } as never, reject),
    /REJECTED:Invalid jInputs/,
  );
  assert.throws(
    () => validateRuntimeInputShapeAndLimits(
      mockEnv,
      { runtimeTxs: [], entityInputs: [], jInputs: [{ jurisdictionName: 'eth', jTxs: sparse }] } as never,
      reject,
    ),
    /REJECTED:Invalid J input at index 0/,
  );
});

run('handles null options and null element in runtimeTxs without raw TypeError', () => {
  validateRuntimeInputShapeAndLimits(
    mockEnv,
    { runtimeTxs: [null], entityInputs: [] } as never,
    reject,
    null as never,
  );
});

run('runtimeJInputFramePrefixLength does not crash on Symbol or null-proto jurisdictionName', () => {
  const len = runtimeJInputFramePrefixLength([
    { jurisdictionName: Symbol('eth'), jTxs: [] },
    { jurisdictionName: Object.create(null), jTxs: [] },
  ] as never);
  assert.equal(len, 2);
});

run('runtimeInputRequiresOutboxCapacity closes whitespace/non-string from bypass and null/sparse crashes', () => {
  assert.equal(runtimeInputRequiresOutboxCapacity([{ from: 'peer-1', entityTxs: [{ type: 'chatMessage' }] }] as never), false);
  assert.equal(runtimeInputRequiresOutboxCapacity([{ from: '   ', entityTxs: [{ type: 'chatMessage' }] }] as never), true);
  assert.equal(runtimeInputRequiresOutboxCapacity([{ from: true, entityTxs: [{ type: 'chatMessage' }] }] as never), true);
  assert.equal(runtimeInputRequiresOutboxCapacity([{ from: 1, entityTxs: [{ type: 'chatMessage' }] }] as never), true);
  assert.equal(runtimeInputRequiresOutboxCapacity([null] as never), true);
  assert.equal(runtimeInputRequiresOutboxCapacity([{ entityTxs: [null] }] as never), true);
  assert.equal(runtimeInputRequiresOutboxCapacity(new Array(2) as never), true);
});

console.log(`ALL PASSED: ${passed}/${passed} passed, 0 failed`);
