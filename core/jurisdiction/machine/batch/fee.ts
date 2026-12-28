import type { JBatch } from './types';

export const MIN_BATCH_FEE_OPS = 6;
export const FOUNDATION = '0x' + '0'.repeat(63) + '1';

export const feeOperations = (batch: JBatch) =>
  batch.reserveToReserve.length + batch.reserveToCollateral.length +
  batch.collateralToReserve.length + batch.settlements.length;

export const chargeable = (batch: JBatch) => feeOperations(batch) >= MIN_BATCH_FEE_OPS;

/** A single reserve move can add at most one new qualifying row. */
export const mayChargeMove = (entityId: string, batch: JBatch) =>
  entityId !== FOUNDATION && feeOperations(batch) >= MIN_BATCH_FEE_OPS - 1;
