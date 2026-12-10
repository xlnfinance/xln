import type { RuntimeTx } from '../types';

export type CheckpointBarrierRuntimeTx = Extract<RuntimeTx, { type: 'checkpointBarrier' }>;

const LOCAL_CHECKPOINT_BARRIER = Symbol('xln.local-checkpoint-barrier');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Create the only locally authorized Runtime transaction that forces a checkpoint frame. */
export const createCheckpointBarrierRuntimeTx = (): CheckpointBarrierRuntimeTx => {
  const tx: CheckpointBarrierRuntimeTx = { type: 'checkpointBarrier', data: {} };
  Object.defineProperty(tx, LOCAL_CHECKPOINT_BARRIER, { value: true, enumerable: false });
  return tx;
};

export const isCheckpointBarrierRuntimeTx = (
  tx: RuntimeTx,
): tx is CheckpointBarrierRuntimeTx => isRecord(tx) && tx.type === 'checkpointBarrier';

export const assertCheckpointBarrierRuntimeTxAuthorized = (
  tx: RuntimeTx,
  replay: boolean,
): void => {
  if (!isRecord(tx)) {
    throw new Error('CHECKPOINT_BARRIER_EXTERNAL_RUNTIME_TX_REJECTED');
  }
  if (!isCheckpointBarrierRuntimeTx(tx)) return;
  if (typeof replay !== 'boolean') {
    throw new Error('CHECKPOINT_BARRIER_EXTERNAL_RUNTIME_TX_REJECTED');
  }
  if (
    replay === true ||
    (Object.prototype.hasOwnProperty.call(tx, LOCAL_CHECKPOINT_BARRIER) &&
      (tx as CheckpointBarrierRuntimeTx & { [LOCAL_CHECKPOINT_BARRIER]?: unknown })[
        LOCAL_CHECKPOINT_BARRIER
      ] === true)
  ) {
    return;
  }
  throw new Error('CHECKPOINT_BARRIER_EXTERNAL_RUNTIME_TX_REJECTED');
};
