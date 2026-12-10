import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { EntityInput, EntityReplica } from '../../../entity/types';

if (typeof (globalThis as { require?: unknown }).require !== 'function') {
  (globalThis as { require?: unknown }).require = createRequire(import.meta.url);
}

const {
  getEntityMempoolAdmissionError,
  isEntityInputWellFormed,
  validateVotingPower,
} = await import('../../../entity/consensus/replica-validation');

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

test('validateVotingPower rejects non-bigint values (NaN, undefined, null, object, string, float)', () => {
  assert.equal(validateVotingPower(Number.NaN as unknown as bigint), false);
  assert.equal(validateVotingPower(undefined as unknown as bigint), false);
  assert.equal(validateVotingPower(null as unknown as bigint), false);
  assert.equal(validateVotingPower({} as unknown as bigint), false);
  assert.equal(validateVotingPower('100' as unknown as bigint), false);
  assert.equal(validateVotingPower(1.5 as unknown as bigint), false);
  assert.equal(validateVotingPower(-1n), false);
  assert.equal(validateVotingPower(0n), true);
  assert.equal(validateVotingPower(42n), true);
});

test('getEntityMempoolAdmissionError rejects non-boolean trustedLocalCrossJurisdiction coercion', () => {
  const replica = { mempool: [] } as unknown as EntityReplica;
  const input = {
    entityId: '0x01',
    entityTxs: [{ type: 'runtimeOutput', data: { protocol: 'cross-j' } }],
  } as unknown as EntityInput;
  assert.match(
    getEntityMempoolAdmissionError(replica, input, 'false' as unknown as boolean) ?? '',
    /must be boolean/,
  );
  assert.match(
    getEntityMempoolAdmissionError(replica, input, 1 as unknown as boolean) ?? '',
    /must be boolean/,
  );
  assert.equal(getEntityMempoolAdmissionError(replica, input, true), null);
});

test('getEntityMempoolAdmissionError rejects sparse arrays and null tx.data in trusted cross-j lane', () => {
  const replica = { mempool: [] } as unknown as EntityReplica;
  const sparse = [{ type: 'runtimeOutput', data: { protocol: 'cross-j' } }];
  sparse.length = 3;
  assert.match(
    getEntityMempoolAdmissionError(replica, { entityId: '0x01', entityTxs: sparse } as unknown as EntityInput, true) ?? '',
    /non-cross-j/,
  );
  const nullData = [{ type: 'runtimeOutput', data: null }];
  assert.match(
    getEntityMempoolAdmissionError(replica, { entityId: '0x01', entityTxs: nullData } as unknown as EntityInput, true) ?? '',
    /non-cross-j/,
  );
});

test('isEntityInputWellFormed rejects negative or inverted leaderTimeoutVote views/heights and blank fields', () => {
  const baseVote = {
    entityId: '0x01',
    voterId: '0x02',
    signature: '0xdeadbeef',
    targetHeight: 1,
    fromView: 0,
    toView: 1,
  };
  assert.equal(isEntityInputWellFormed({ entityId: '0x01', leaderTimeoutVote: baseVote } as unknown as EntityInput), true);
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', leaderTimeoutVote: { ...baseVote, targetHeight: -1 } } as unknown as EntityInput),
    false,
  );
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', leaderTimeoutVote: { ...baseVote, fromView: -1 } } as unknown as EntityInput),
    false,
  );
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', leaderTimeoutVote: { ...baseVote, fromView: 2, toView: 2 } } as unknown as EntityInput),
    false,
  );
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', leaderTimeoutVote: { ...baseVote, fromView: 3, toView: 1 } } as unknown as EntityInput),
    false,
  );
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', leaderTimeoutVote: { ...baseVote, signature: '   ' } } as unknown as EntityInput),
    false,
  );
});

test('isEntityInputWellFormed rejects sparse entityTxs and non-string type or non-object data', () => {
  const sparse = [{ type: 'noop', data: {} }];
  sparse.length = 2;
  assert.equal(isEntityInputWellFormed({ entityId: '0x01', entityTxs: sparse } as unknown as EntityInput), false);
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', entityTxs: [{ type: 123, data: {} }] } as unknown as EntityInput),
    false,
  );
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', entityTxs: [{ type: 'noop', data: 'bad' }] } as unknown as EntityInput),
    false,
  );
  assert.equal(
    isEntityInputWellFormed({ entityId: '0x01', entityTxs: [{ type: 'noop', data: {} }] } as unknown as EntityInput),
    true,
  );
});

console.log(`ALL ${passed} TESTS PASSED (0 failures)`);
