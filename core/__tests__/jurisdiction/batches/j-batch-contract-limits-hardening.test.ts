import assert from 'node:assert/strict';
import {
  J_BATCH_CONTRACT_LIMITS,
  assertDisputeArgumentsWithinContractLimits,
  assertDisputeProofBodyWithinContractLimits,
  encodedHexBytes,
  getJBatchContractLimitIssue,
  requireArrayRoom,
  requireBatchRoom,
} from '../../../jurisdiction/machine/batch/limits';
import type { JBatch } from '../../../jurisdiction/machine/batch/types';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

const emptyBatch = (): JBatch => ({
  reserveToReserve: [],
  reserveToCollateral: [],
  collateralToReserve: [],
  settlements: [],
  disputeStarts: [],
  counterDisputes: [],
  disputeFinalizations: [],
  externalTokenToReserve: [],
  reserveToExternalToken: [],
  revealSecrets: [],
  hashLadderRegistrations: [],
});

test('requireArrayRoom rejects NaN, Infinity, floats, and negative bounds', () => {
  assert.throws(() => requireArrayRoom('ops', 10, Number.NaN, 50), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireArrayRoom('ops', Number.NaN, 1, 50), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireArrayRoom('ops', 10, 1, Number.NaN), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireArrayRoom('ops', -100, 60, 50), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireArrayRoom('ops', 10, -5, 50), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireArrayRoom('ops', 10, 1.5, 50), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireArrayRoom('ops', 10, Number.POSITIVE_INFINITY, 50), /J_BATCH_LIMIT_INVALID/);
  requireArrayRoom('ops', 10, 5, 15);
});

test('requireBatchRoom rejects negative, NaN, and non-integer addedOps', () => {
  const batch = emptyBatch();
  assert.throws(() => requireBatchRoom(batch, 'op', -1), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireBatchRoom(batch, 'op', Number.NaN), /J_BATCH_LIMIT_INVALID/);
  assert.throws(() => requireBatchRoom(batch, 'op', 1.5), /J_BATCH_LIMIT_INVALID/);
  requireBatchRoom(batch, 'op', 0);
  requireBatchRoom(batch, 'op', 50);
  assert.throws(() => requireBatchRoom(batch, 'op', 51), /J_BATCH_LIMIT_EXCEEDED/);
});

test('encodedHexBytes rejects non-string objects with hex toString coercion', () => {
  const spoofed = { toString: () => '0x1234' };
  assert.throws(() => encodedHexBytes(spoofed as unknown as string, 'proof'), /J_DISPUTE_HEX_INVALID/);
  assert.throws(() => encodedHexBytes(null as unknown as string, 'proof'), /J_DISPUTE_HEX_INVALID/);
  assert.equal(encodedHexBytes('0x1234', 'proof'), 2);
});

test('getJBatchContractLimitIssue rejects sparse pairs and non-bigint pair amounts', () => {
  const sparsePairs = new Array(2);
  const batch1 = emptyBatch();
  batch1.reserveToCollateral = [{ tokenId: 1, pairs: sparsePairs } as any];
  assert.match(getJBatchContractLimitIssue(batch1) ?? '', /must not be sparse/);

  const batch2 = emptyBatch();
  batch2.reserveToCollateral = [{ tokenId: 1, pairs: [{ amount: undefined }] } as any];
  assert.match(getJBatchContractLimitIssue(batch2) ?? '', /amounts must be positive/);

  const batch3 = emptyBatch();
  batch3.reserveToCollateral = [{ tokenId: 1, pairs: [{ amount: '10' }] } as any];
  assert.match(getJBatchContractLimitIssue(batch3) ?? '', /amounts must be positive/);

  const batch4 = emptyBatch();
  const sparseOps = new Array(1);
  batch4.reserveToCollateral = sparseOps as any;
  assert.match(getJBatchContractLimitIssue(batch4) ?? '', /must not be sparse/);

  const valid = emptyBatch();
  valid.reserveToCollateral = [{ tokenId: 1, pairs: [{ amount: 5n }] } as any];
  assert.equal(getJBatchContractLimitIssue(valid), null);
});

test('assertDisputeArgumentsWithinContractLimits rejects sparse arrays and non-arrays', () => {
  const sparseArgs: string[] = ['0x01'];
  sparseArgs.length = 3;
  assert.throws(() => assertDisputeArgumentsWithinContractLimits(sparseArgs, 'args'), /J_DISPUTE_HEX_INVALID/);
  assert.throws(
    () => assertDisputeArgumentsWithinContractLimits(null as unknown as string[], 'args'),
    /J_DISPUTE_HEX_INVALID/,
  );
  assertDisputeArgumentsWithinContractLimits(['0x01', '0x02'], 'args');
});

test('assertDisputeProofBodyWithinContractLimits rejects single-element sparse or coerced tokenIds', () => {
  const sparseTokenIds = new Array(1);
  assert.throws(
    () =>
      assertDisputeProofBodyWithinContractLimits(
        { tokenIds: sparseTokenIds, offdeltas: [0n], transformers: [] } as any,
        'ctx',
        '0x00',
      ),
    /J_DISPUTE_PROOFBODY_TOKEN_ORDER_INVALID/,
  );
  assert.throws(
    () =>
      assertDisputeProofBodyWithinContractLimits(
        { tokenIds: [true], offdeltas: [0n], transformers: [] } as any,
        'ctx',
        '0x00',
      ),
    /J_DISPUTE_PROOFBODY_TOKEN_ORDER_INVALID/,
  );
  assert.throws(
    () =>
      assertDisputeProofBodyWithinContractLimits(
        { tokenIds: [-1n], offdeltas: [0n], transformers: [] } as any,
        'ctx',
        '0x00',
      ),
    /J_DISPUTE_PROOFBODY_TOKEN_ORDER_INVALID/,
  );
  assertDisputeProofBodyWithinContractLimits(
    { tokenIds: [1n, 2n], offdeltas: [0n, 0n], transformers: [] } as any,
    'ctx',
    '0x00',
  );
});

console.log(`ALL ${passed} TESTS PASSED (0 failures)`);
