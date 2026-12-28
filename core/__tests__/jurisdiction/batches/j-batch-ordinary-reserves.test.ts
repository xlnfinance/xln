import { expect, test } from 'bun:test';
import { getReserveCandidateIssue } from '../../../entity/tx/handlers/j-batch/j-batch-reserve-admission';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import {
  batchAddSettlement, draftFreeReserves, initJBatch, J_BATCH_CONTRACT_LIMITS, simulateDraftBatchReserveAvailability,
} from '../../../jurisdiction/machine/batch';
import { ordinaryCalls } from '../../../jurisdiction/machine/batch/partition';
import { compileOps } from '../../../protocol/settlement/operations';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

test('reserve admission and rebalance close flash credit at the same byte boundary as broadcast', () => {
  const owner = entity('11');
  const state = makeState(owner, addr('33'), makeJurisdiction('batch-credit', 31337, 'aa', 'bb'));
  const queue = initJBatch();
  state.jBatchState = queue;
  const incoming = Array.from({ length: 32 }, (_, i) => ({ type: 'r2r' as const, tokenId: i + 2, amount: 1n }));
  for (let i = 0; i < 27; i++) {
    const { diffs } = compileOps(incoming, false);
    batchAddSettlement(queue, owner, entity((0x21 + i).toString(16)), diffs, [], '0x' + 'ab'.repeat(512), 1, owner);
  }
  // The first 26 credits can fund this transfer. The 27th can only fund the next call.
  const spend = { receivingEntity: entity('55'), tokenId: 2, amount: 27n };
  const issue = { opType: 'reserveToReserve', tokenId: 2, unrepaidDeficit: 1n };
  expect(getReserveCandidateIssue(state, { type: 'reserveToReserve', ...spend })).toMatchObject(issue);
  expect(getReserveCandidateIssue(state, { type: 'reserveToReserve', ...spend, amount: 26n })).toBeNull();
  const { batch } = queue;
  batch.reserveToReserve.push(spend);
  expect(nextBroadcast(queue, 1, false)?.selected.settlements).toHaveLength(26);
  expect(simulateDraftBatchReserveAvailability(owner, state.reserves, batch, undefined).issues[0]).toMatchObject(issue);
  expect(draftFreeReserves(owner, state.reserves, batch, undefined).size).toBe(0);
  spend.amount = 26n;
  expect(draftFreeReserves(owner, state.reserves, batch, undefined).get(2)).toBe(1n);
});

test('an indivisible operation larger than one call fails explicitly without consuming the queue', () => {
  const queue = initJBatch();
  queue.batch.collateralToReserve.push({
    counterparty: entity('22'), tokenId: 2, amount: 1n, nonce: 1,
    sig: '0x' + 'ab'.repeat(J_BATCH_CONTRACT_LIMITS.maxEncodedBatchBytes),
  });
  const issue = 'J_BATCH_ORDINARY_OPERATION_EXCEEDS_CALL_LIMIT';
  expect(() => ordinaryCalls(queue.batch)).toThrow(issue);
  expect(() => nextBroadcast(queue, 1, false)).toThrow(issue);
  expect(queue.batch.collateralToReserve).toHaveLength(1);
});
