import { expect, test } from 'bun:test';

import type { RuntimeTx } from '../../../runtime/types';
import {
  assertCheckpointBarrierRuntimeTxAuthorized,
  createCheckpointBarrierRuntimeTx,
  isCheckpointBarrierRuntimeTx,
} from '../../../runtime/checkpoint/barrier';

test('rejects non-boolean replay coercion, prototype-inherited markers, and malformed inputs', () => {
  const local = createCheckpointBarrierRuntimeTx();
  const unmarked = { type: 'checkpointBarrier', data: {} } as unknown as RuntimeTx;
  const inherited = Object.assign(Object.create(local), {
    type: 'checkpointBarrier',
    data: {},
  }) as unknown as RuntimeTx;

  expect(isCheckpointBarrierRuntimeTx(local)).toBe(true);
  expect(isCheckpointBarrierRuntimeTx(null as unknown as RuntimeTx)).toBe(false);
  expect(isCheckpointBarrierRuntimeTx(undefined as unknown as RuntimeTx)).toBe(false);
  expect(isCheckpointBarrierRuntimeTx([] as unknown as RuntimeTx)).toBe(false);

  expect(() => assertCheckpointBarrierRuntimeTxAuthorized(local, false)).not.toThrow();
  expect(() => assertCheckpointBarrierRuntimeTxAuthorized(unmarked, true)).not.toThrow();
  expect(() => assertCheckpointBarrierRuntimeTxAuthorized(inherited, false)).toThrow(
    'CHECKPOINT_BARRIER_EXTERNAL_RUNTIME_TX_REJECTED',
  );

  for (const badReplay of ['false', 'true', 1, {}, [], undefined, null]) {
    expect(() =>
      assertCheckpointBarrierRuntimeTxAuthorized(unmarked, badReplay as unknown as boolean),
    ).toThrow('CHECKPOINT_BARRIER_EXTERNAL_RUNTIME_TX_REJECTED');
  }

  for (const badTx of [null, undefined, 'checkpointBarrier', 42, []]) {
    expect(() =>
      assertCheckpointBarrierRuntimeTxAuthorized(badTx as unknown as RuntimeTx, false),
    ).toThrow('CHECKPOINT_BARRIER_EXTERNAL_RUNTIME_TX_REJECTED');
  }
});
