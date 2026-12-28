import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { EntityState } from '../../../types';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import {
  cloneJBatch,
  createEmptyBatch,
  getOpenOutgoingDebtTotals,
  simulateDraftBatchReserveAvailability,
  type DraftBatchReserveIssue,
  type JBatch,
} from '../../../../jurisdiction/machine/batch';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

/** In the order in which the contract carries them out. */
export const ORDINARY_FAMILIES = [
  'externalTokenToReserve', 'reserveToReserve', 'collateralToReserve', 'settlements', 'reserveToCollateral',
  'reserveToExternalToken',
] as const satisfies readonly (keyof JBatch)[];

/** Move every op of one family after the first `keep` to the front of `to`. */
export const moveOps = <F extends keyof JBatch>(from: JBatch, to: JBatch, family: F, keep: number): void => {
  const moved = (from[family] as JBatch[F][number][]).splice(keep);
  to[family] = [...moved, ...to[family]] as JBatch[F];
};

type Deposit = { receivingEntity: string; counterparty: string; tokenId: number; amount: bigint };

type ReserveCandidate =
  | { type: 'reserveToReserve' | 'reserveToExternalToken'; receivingEntity: string; tokenId: number; amount: bigint }
  | ({ type: 'reserveToCollateral' } & Deposit);

/** One pair is one uint256 on chain, so the sum of its deposits has the bound of each. */
export const depositFitsPair = (batch: JBatch | undefined, deposit: Deposit): boolean => {
  const pairs = batch?.reserveToCollateral.find(op =>
    op.receivingEntity === deposit.receivingEntity && op.tokenId === deposit.tokenId)?.pairs;
  return (pairs?.find(pair => pair.entity === deposit.counterparty)?.amount ?? 0n) + deposit.amount <= UINT256_MAX;
};

/** Put the candidate where the batch builder would, and return its place in the family. */
const appendCandidate = (batch: JBatch, candidate: ReserveCandidate): number => {
  const { tokenId, amount, receivingEntity } = candidate;
  if (candidate.type !== 'reserveToCollateral') {
    return batch[candidate.type].push({ receivingEntity, tokenId, amount }) - 1;
  }
  const deposits = batch.reserveToCollateral;
  const entity = candidate.counterparty;
  const existing = deposits.find(op => op.receivingEntity === receivingEntity && op.tokenId === tokenId);
  if (!existing) return deposits.push({ tokenId, receivingEntity, pairs: [{ entity, amount }] }) - 1;
  const pair = existing.pairs.find(item => item.entity === entity);
  if (pair) pair.amount += amount;
  else existing.pairs.push({ entity, amount });
  return deposits.indexOf(existing);
};

// A new transfer can invalidate a different operation later in the batch.
// Describe the simulated failure, including its own token and amount.
const describeReserveIssue = (issue: DraftBatchReserveIssue): string => {
  if (issue.lockedControlReserve) {
    return `❌ Locked own CONTROL reserve cannot leave Depository except to statutory treasury (token ${issue.tokenId}, ${issue.opType}[${issue.opIndex}])`;
  }
  if (issue.unresolvedDebtIndex !== undefined) {
    return `❌ Settlement ${issue.opIndex} cannot forgive debt ${issue.unresolvedDebtIndex} for token ${issue.tokenId}`;
  }
  const purpose = issue.opType === 'reserveToCollateral' ? ' for collateral deposit' : '';
  return `❌ Insufficient spendable reserve${purpose}: have ${issue.availableAfterDebt}, ` +
    `need ${issue.requiredAmount} token ${issue.tokenId} (${issue.opType}[${issue.opIndex}])`;
};

export function getReserveCandidateIssue(
  state: EntityState,
  candidate: ReserveCandidate,
): DraftBatchReserveIssue | null {
  const batch = cloneJBatch(state.jBatchState?.batch ?? createEmptyBatch());
  let operationIndex = appendCandidate(batch, candidate);
  // Batches that were signed and wait to leave spend the same reserve first.
  for (const signed of [...(state.jBatchState?.recoveryBatches ?? [])].reverse()) {
    operationIndex += signed[candidate.type].length;
    for (const family of ORDINARY_FAMILIES) moveOps(cloneJBatch(signed), batch, family, 0);
  }
  const simulation = simulateDraftBatchReserveAvailability(
    state.entityId,
    state.reserves,
    batch,
    getOpenOutgoingDebtTotals(state.outDebtsByToken),
    state.outDebtsByToken,
  );
  const candidateIssue = simulation.issues.find((issue) =>
    issue.opType === candidate.type && issue.opIndex === operationIndex
  );
  return candidateIssue ?? simulation.issues[0] ?? null;
}

/** A move that the reserve cannot pay for never enters the batch. */
export const requireReserveForCandidate = (state: EntityState, txType: string, candidate: ReserveCandidate): void => {
  const issue = getReserveCandidateIssue(state, candidate);
  if (!issue) return;
  jBatchActionLog.error('reserve_admission_failed', {
    entity: shortId(state.entityId),
    txType,
    tokenId: issue.tokenId,
    operation: issue.opType,
    operationIndex: issue.opIndex,
    unresolvedDebtIndex: issue.unresolvedDebtIndex,
    currentReserve: issue.availableAfterDebt.toString(),
    amount: issue.requiredAmount.toString(),
  });
  throw new MalformedEntityFrameInputError(txType, describeReserveIssue(issue));
};
