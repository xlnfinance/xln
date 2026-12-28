import { expect, test } from 'bun:test';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { createEmptyBatch, initJBatch, supersedeSentBatch } from '../../../jurisdiction/machine/batch';
import { encodeRuntimeAdapterMessage } from '../../../node/api/runtime-adapter/codec';
import { compactEntityCoreForRemote } from '../../../node/api/runtime-adapter/read/compact-view';
import { projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { XLN_PROTOCOL_VERSION } from '../../../protocol/version';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const setup = () => {
  const state = makeState(entity('11'), addr('33'), makeJurisdiction('compact-draft', 31337, 'aa', 'bb'));
  const queue = initJBatch();
  state.jBatchState = queue;
  return { queue, view: () => compactEntityCoreForRemote(projectEntityCoreDoc(state)) };
};

test('a priced batch returned to a full draft shows every transfer in broadcast order', () => {
  const { queue, view } = setup();
  const rows = Array.from({ length: 100 }, (_, i) => ({
    receivingEntity: entity(i < 50 ? '22' : '44'), tokenId: 1, amount: BigInt(i + 1),
  }));
  const earlier = { ...createEmptyBatch(), reserveToReserve: rows.slice(0, 50) };
  queue.sentBatch = {
    batch: earlier, batchHash: entity('55'), encodedBatch: '0x1234', entityNonce: 1,
    firstSubmittedAt: 1, lastSubmittedAt: 1, submitAttempts: 1, feeOverrides: { maxFeePerGasWei: '30' },
  };
  queue.batch.reserveToReserve = rows.slice(50);
  supersedeSentBatch(queue, earlier);
  const first = nextBroadcast(queue, 1, false)!;
  const second = nextBroadcast({ batch: first.draft, recoveryBatches: first.recoveryBatches }, 2, true)!;
  expect(first.selected.reserveToReserve).toEqual(rows.slice(0, 50));
  expect(second.selected.reserveToReserve).toEqual(rows.slice(50));
  expect(view().jBatchState?.batch.reserveToReserve).toEqual(rows);
});

test('all ordinary families keep both calls, with settlement signatures redacted', () => {
  const { queue, view } = setup();
  const { batch } = queue;
  const owner = entity('11');
  const peer = entity('22');
  const payment = { receivingEntity: peer, tokenId: 1, amount: 1n };
  const repeat = <T>(row: T) => Array.from({ length: 51 }, () => ({ ...row }));
  batch.externalTokenToReserve = repeat({
    entity: owner, tokenType: 0, externalTokenId: 0n, internalTokenId: 1, amount: 1n, contractAddress: addr('55'),
  });
  expect(view().jBatchState?.batch.externalTokenToReserve).toEqual(batch.externalTokenToReserve);
  batch.externalTokenToReserve = [];
  batch.reserveToExternalToken = repeat({ ...payment, receivingEntity: '0x' + '00'.repeat(12) + '33'.repeat(20) });
  expect(view().jBatchState?.batch.reserveToExternalToken).toEqual(batch.reserveToExternalToken);
  batch.reserveToExternalToken = [];
  batch.collateralToReserve = repeat({ counterparty: peer, tokenId: 1, amount: 1n, nonce: 1, sig: '0x1234' });
  expect(view().jBatchState?.batch.collateralToReserve).toEqual(batch.collateralToReserve);
  batch.collateralToReserve = [];
  batch.reserveToCollateral = repeat({ receivingEntity: owner, tokenId: 1, pairs: [{ entity: peer, amount: 1n }] });
  expect(view().jBatchState?.batch.reserveToCollateral).toEqual(batch.reserveToCollateral);
  batch.reserveToCollateral = [];
  batch.settlements = repeat({
    leftEntity: owner, rightEntity: peer, diffs: [], forgiveDebts: [], nonce: 1, sig: '0x1234',
  });
  const rows = view().jBatchState?.batch.settlements;
  expect(rows).toHaveLength(51);
  expect(rows?.every(row => row.sig === '[redacted]')).toBe(true);
});

test('an oversized sample still keeps at most 50 settlements and stays inside the remote view budget', () => {
  const { queue, view } = setup();
  queue.batch.settlements = Array.from({ length: 10_000 }, (_, i) => ({
    leftEntity: entity('11'), rightEntity: entity('22'), diffs: [], forgiveDebts: [], nonce: i + 1, sig: '0x1234',
  }));
  const payload = view();
  const rows = payload.jBatchState?.batch.settlements;
  expect(rows).toHaveLength(50);
  expect(rows?.[0]?.nonce).toBe(9_951);
  expect(rows?.at(-1)?.sig).toBe('[redacted]');
  const encoded = encodeRuntimeAdapterMessage({ v: XLN_PROTOCOL_VERSION, inReplyTo: 'batch-budget', ok: true, payload });
  expect(encoded.byteLength).toBeLessThan(1_048_576);
});
