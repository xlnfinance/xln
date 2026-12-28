import { expect, test } from 'bun:test';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import {
  batchAddSettlement, createEmptyBatch, encodedJBatchBytes, encodeJBatch, getJBatchContractLimitIssue,
  initJBatch, J_BATCH_CONTRACT_LIMITS,
} from '../../../jurisdiction/machine/batch';
import { ordinaryCalls } from '../../../jurisdiction/machine/batch/partition';
import { compactEntityCoreForRemote } from '../../../node/api/runtime-adapter/read/compact-view';
import { projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { compileOps } from '../../../protocol/settlement/operations';
import { foundationDraft } from '../../../runtime/j-submit/gas/foundation-fee';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const owner = entity('11');
const peer = entity('22');
const bytes = (length: number) => '0x' + 'ab'.repeat(length);
const limit = J_BATCH_CONTRACT_LIMITS.maxEncodedBatchBytes;
const transfers = Array.from({ length: 32 }, (_, i) => ({ type: 'r2r' as const, tokenId: i + 2, amount: 1n }));

function fullDraft() {
  const queue = initJBatch();
  for (let i = 0; i < 32; i++) {
    const { diffs, forgiveDebts } = compileOps(transfers, true);
    batchAddSettlement(queue, owner, entity((0x21 + i).toString(16)), diffs, forgiveDebts, bytes(512), 1, owner);
  }
  return queue;
}

test('32 settlements with 32 distinct tokens fit the counters but require two paid calls', () => {
  const queue = fullDraft();
  const { batch } = queue;
  expect(getJBatchContractLimitIssue(batch)).toBeNull();
  expect(() => encodeJBatch(batch)).toThrow('J_BATCH_ENCODED_BYTES_EXCEEDED');
  const calls = ordinaryCalls(batch);
  expect(calls.map(call => call.settlements.length)).toEqual([26, 6]);
  expect(calls[1]!.settlements[0]).toBe(batch.settlements[26]);
  const first = nextBroadcast(queue, 1, false)!;
  const second = nextBroadcast({ batch: first.draft, recoveryBatches: first.recoveryBatches }, 2, true)!;
  expect([first.selected, second.selected]).toEqual(calls);
  expect(second.recoveryBatches).toEqual([]);
  expect([...first.selected.settlements, ...second.selected.settlements]).toEqual(batch.settlements);
  for (const call of calls) expect(() => encodeJBatch(call)).not.toThrow();
  const reserves = new Map(transfers.map(({ tokenId }) => [tokenId, 100n] as const));
  const quote = foundationDraft({ entityId: owner, height: 1, reserves, jBatchState: queue });
  expect(quote?.blocked).toBeUndefined();
  expect(quote?.charges).toBe(2);
});

test('mixed families fit at the exact ABI limit and defer the suffix after one more signature byte', () => {
  const batch = createEmptyBatch();
  batch.externalTokenToReserve.push({
    entity: owner, contractAddress: addr('33'), tokenType: 0, externalTokenId: 0n, internalTokenId: 2, amount: 1n,
  });
  batch.reserveToReserve.push({ receivingEntity: peer, tokenId: 2, amount: 1n });
  batch.collateralToReserve.push({ counterparty: peer, tokenId: 2, amount: 1n, nonce: 1, sig: bytes(33) });
  const row = {
    leftEntity: owner, rightEntity: entity('44'), nonce: 1, sig: '0x',
    diffs: compileOps(transfers.slice(0, 2), true).diffs,
    forgiveDebts: [{ leftIsDebtor: false, tokenId: 2, debtIndex: 0, createdSeq: 1n }],
  };
  batch.settlements.push(row);
  batch.reserveToCollateral.push({
    receivingEntity: owner, tokenId: 2, pairs: [{ entity: peer, amount: 1n }, { entity: entity('55'), amount: 2n }],
  });
  batch.reserveToExternalToken.push({ receivingEntity: '0x' + '00'.repeat(12) + '66'.repeat(20), tokenId: 2, amount: 1n });
  // Use the actual encoder to set the boundary independently of the planner's arithmetic.
  const padding = limit - encodedJBatchBytes(batch);
  row.sig = bytes(padding);
  expect(encodedJBatchBytes(batch)).toBe(limit);
  expect(ordinaryCalls(batch)).toHaveLength(1);
  row.sig = bytes(padding + 1);
  expect(encodedJBatchBytes(batch)).toBe(limit + 32);
  const calls = ordinaryCalls(batch);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.reserveToCollateral[0]).toBe(batch.reserveToCollateral[0]);
  expect(calls[1]).toEqual({ ...createEmptyBatch(), reserveToExternalToken: batch.reserveToExternalToken });
  // No later, smaller withdrawal can jump over a collateral deposit that no longer fits.
  row.sig = bytes(padding + 4 * 32);
  const [first, second] = ordinaryCalls(batch);
  expect(first!.reserveToCollateral).toEqual([]);
  expect(second!.reserveToCollateral[0]).toBe(batch.reserveToCollateral[0]);
  expect(second!.reserveToExternalToken[0]).toBe(batch.reserveToExternalToken[0]);
});

test('the compact wallet projection keeps the same call boundaries after signature redaction', () => {
  const state = makeState(owner, addr('33'), makeJurisdiction('batch-size', 31337, 'aa', 'bb'));
  state.jBatchState = fullDraft();
  for (let pass = 0; pass < 2; pass++) {
    const projected = compactEntityCoreForRemote(projectEntityCoreDoc(state)).jBatchState!;
    expect(projected.batch.settlements.every(row => row.sig === '[redacted]')).toBe(true);
    expect(ordinaryCalls(projected.batch).map(call => call.settlements.length)).toEqual([26, 6]);
    state.jBatchState = projected;
  }
});
