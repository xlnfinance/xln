import type { JBatch } from './types';

export type Deposit = { receivingEntity: string; counterparty: string; tokenId: number; amount: bigint };

export type ReserveCandidate =
  | { type: 'reserveToReserve' | 'reserveToExternalToken'; receivingEntity: string; tokenId: number; amount: bigint }
  | ({ type: 'reserveToCollateral' } & Deposit);

/** Put the candidate where the batch builder would, and return the affected row. */
export const appendCandidate = (batch: JBatch, candidate: ReserveCandidate) => {
  const { tokenId, amount, receivingEntity } = candidate;
  if (candidate.type !== 'reserveToCollateral') {
    const row = { receivingEntity, tokenId, amount };
    batch[candidate.type].push(row);
    return row;
  }
  const deposits = batch.reserveToCollateral;
  const entity = candidate.counterparty;
  const existing = deposits.find(op => op.receivingEntity === receivingEntity && op.tokenId === tokenId);
  if (!existing) {
    const row = { tokenId, receivingEntity, pairs: [{ entity, amount }] };
    deposits.push(row);
    return row;
  }
  const pair = existing.pairs.find(item => item.entity === entity);
  if (pair) pair.amount += amount;
  else existing.pairs.push({ entity, amount });
  return existing;
};
