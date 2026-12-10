import assert from 'node:assert/strict';
import { validateRuntimeTx } from '../../../runtime/decode/runtime-tx';

const BYTES32 = '0x' + 'ab'.repeat(32);

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('accepts valid recordJSubmitResult with string outcome', () => {
  const tx = {
    type: 'recordJSubmitResult',
    data: {
      entityId: 'e1',
      signerId: 's1',
      jurisdictionName: 'eth',
      batchHash: BYTES32,
      entityNonce: 0,
      batchGeneration: 1,
      attemptId: 'att-1',
      attemptNumber: 1,
      attemptedAt: 1000,
      outcome: 'submitted',
    },
  };
  assert.equal(validateRuntimeTx(tx, 'TEST'), tx);
});

run('rejects array-coerced outcome in recordJSubmitResult', () => {
  assert.throws(
    () => validateRuntimeTx({
      type: 'recordJSubmitResult',
      data: {
        entityId: 'e1',
        signerId: 's1',
        jurisdictionName: 'eth',
        batchHash: BYTES32,
        entityNonce: 0,
        batchGeneration: 1,
        attemptId: 'att-1',
        attemptNumber: 1,
        attemptedAt: 1000,
        outcome: ['submitted'],
      },
    }, 'TEST'),
    /TEST_DATA_OUTCOME/,
  );
});

run('rejects array-coerced outcome in recordEntityRegistryActionSubmitResult', () => {
  assert.throws(
    () => validateRuntimeTx({
      type: 'recordEntityRegistryActionSubmitResult',
      data: {
        entityId: 'e1',
        signerId: 's1',
        jurisdictionName: 'eth',
        actionHash: BYTES32,
        actionNonce: 0n,
        generation: 1,
        attemptId: 'att-1',
        attemptNumber: 1,
        attemptedAt: 1000,
        outcome: ['reconciled'],
      },
    }, 'TEST'),
    /TEST_DATA_OUTCOME/,
  );
});

run('rejects array-coerced outcome in recordGovernanceJSubmitResult', () => {
  assert.throws(
    () => validateRuntimeTx({
      type: 'recordGovernanceJSubmitResult',
      data: {
        entityId: 'e1',
        signerId: 's1',
        jurisdictionName: 'eth',
        proposalHash: BYTES32,
        payloadHash: BYTES32,
        attemptId: BYTES32,
        attemptNumber: 1,
        attemptedAt: 1000,
        outcome: ['submitted'],
      },
    }, 'TEST'),
    /TEST_DATA_OUTCOME/,
  );
});

run('rejects sparse results array in resolveNumberedRegistrationIntent', () => {
  const sparse = new Array(2);
  assert.throws(
    () => validateRuntimeTx({
      type: 'resolveNumberedRegistrationIntent',
      data: {
        kind: 'completed',
        intentId: 'i1',
        requestHash: BYTES32,
        transactionHash: BYTES32,
        results: sparse,
      },
    }, 'TEST'),
    /TEST_DATA_RESULT_0/,
  );
});

run('rejects non-numeric and negative wei fee overrides in retryJSubmit', () => {
  for (const badFee of ['-1', 'NaN', '0x10', '01', '12.34', 'abc']) {
    assert.throws(
      () => validateRuntimeTx({
        type: 'retryJSubmit',
        data: {
          entityId: 'e1',
          signerId: 's1',
          jurisdictionName: 'eth',
          batchHash: BYTES32,
          entityNonce: 0,
          batchGeneration: 1,
          feeOverrides: { maxFeePerGasWei: badFee },
        },
      }, 'TEST'),
      /TEST_DATA_FEES_MAX_FEE/,
    );
  }
  const ok = {
    type: 'retryJSubmit',
    data: {
      entityId: 'e1',
      signerId: 's1',
      jurisdictionName: 'eth',
      batchHash: BYTES32,
      entityNonce: 0,
      batchGeneration: 1,
      feeOverrides: { maxFeePerGasWei: '1000000000', maxPriorityFeePerGasWei: '0' },
    },
  };
  assert.equal(validateRuntimeTx(ok, 'TEST'), ok);
});

run('rejects non-hex and oversized rawTransaction in recordJPreparedTransaction', () => {
  for (const badRaw of ['not-hex', '0x', '0x123', '0xABCD', '0x' + 'aa'.repeat(262_145)]) {
    assert.throws(
      () => validateRuntimeTx({
        type: 'recordJPreparedTransaction',
        data: {
          jurisdictionName: 'eth',
          attemptId: 'att-1',
          rawTransaction: badRaw,
        },
      }, 'TEST'),
      /TEST_DATA_rawTransaction/,
    );
  }
  const ok = {
    type: 'recordJPreparedTransaction',
    data: {
      jurisdictionName: 'eth',
      attemptId: 'att-1',
      rawTransaction: '0x02f8',
    },
  };
  assert.equal(validateRuntimeTx(ok, 'TEST'), ok);
});

console.log(`ALL PASSED: ${passed}/${passed} passed, 0 failed`);
