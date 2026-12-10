import assert from 'node:assert/strict';
import {
  getEntityFrameJRangeBudgetError,
  getJRangeClaimsProposableBudgetError,
  selectEntityTxsWithinJRangeBudget,
  type JRangeBody,
} from '../../../jurisdiction/machine/range-budget';
import type { EntityTx } from '../../../types/entity-tx';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

const validClaim = (): JRangeBody => ({
  jurisdictionRef: 'eth:1',
  baseHeight: 0,
  scannedThroughHeight: 1,
  tipBlockHash: `0x${'11'.repeat(32)}`,
  eventHistoryRoot: `0x${'22'.repeat(32)}`,
  rangeHash: `0x${'33'.repeat(32)}`,
  blocks: [],
});

test('getJRangeClaimsProposableBudgetError rejects coerced non-number heights (null, boolean, string, array, Symbol, null-proto)', () => {
  for (const badBase of [null, false, '', '0', [0], Symbol('s'), Object.create(null)]) {
    assert.throws(
      () => getJRangeClaimsProposableBudgetError([{ ...validClaim(), baseHeight: badBase as any }], ['0xabc']),
      /J_RANGE_FRAME_BASE_HEIGHT_INVALID/,
    );
  }
  for (const badScanned of [true, '1', [1], Symbol('s'), Object.create(null)]) {
    assert.throws(
      () =>
        getJRangeClaimsProposableBudgetError(
          [{ ...validClaim(), baseHeight: 0, scannedThroughHeight: badScanned as any }],
          ['0xabc'],
        ),
      /J_RANGE_FRAME_SCANNED_HEIGHT_INVALID/,
    );
  }
  assert.equal(getJRangeClaimsProposableBudgetError([validClaim()], ['0xabc']), null);
});

test('getJRangeClaimsProposableBudgetError rejects sparse and blank/non-string proposerSignerIds', () => {
  const sparseProposers = new Array(2);
  assert.throws(
    () => getJRangeClaimsProposableBudgetError([validClaim()], sparseProposers),
    /J_RANGE_FRAME_PROPOSER_SPARSE/,
  );
  assert.throws(
    () => getJRangeClaimsProposableBudgetError([validClaim()], ['   ']),
    /J_RANGE_FRAME_PROPOSER_INVALID/,
  );
  assert.throws(
    () => getJRangeClaimsProposableBudgetError([validClaim()], [123 as unknown as string]),
    /J_RANGE_FRAME_PROPOSER_INVALID/,
  );
});

test('getJRangeClaimsProposableBudgetError rejects sparse claims array and null range', () => {
  const sparseClaims: JRangeBody[] = [validClaim()];
  sparseClaims.length = 2;
  assert.throws(
    () => getJRangeClaimsProposableBudgetError(sparseClaims, ['0xabc']),
    /J_RANGE_FRAME_RANGE_SPARSE/,
  );
  assert.throws(
    () => getJRangeClaimsProposableBudgetError([null as unknown as JRangeBody], ['0xabc']),
    /J_RANGE_FRAME_RANGE_INVALID/,
  );
});

test('getEntityFrameJRangeBudgetError and selectEntityTxsWithinJRangeBudget reject sparse and null tx arrays', () => {
  const sparseTxs: EntityTx[] = [{ type: 'noop', data: {} } as unknown as EntityTx];
  sparseTxs.length = 2;
  assert.throws(() => getEntityFrameJRangeBudgetError(sparseTxs), /J_RANGE_FRAME_TX_SPARSE/);
  assert.throws(() => selectEntityTxsWithinJRangeBudget(sparseTxs), /J_RANGE_FRAME_TX_SPARSE/);
  assert.throws(
    () => selectEntityTxsWithinJRangeBudget([null as unknown as EntityTx]),
    /J_RANGE_FRAME_TX_INVALID/,
  );
  const res = selectEntityTxsWithinJRangeBudget([{ type: 'noop', data: {} } as unknown as EntityTx]);
  assert.equal(res.txs.length, 1);
  assert.equal(res.deferredJRangeCount, 0);
});

console.log(`ALL ${passed} TESTS PASSED (0 failures)`);
