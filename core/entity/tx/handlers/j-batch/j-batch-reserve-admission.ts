import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { EntityState } from '../../../types';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import {
  cloneJBatch,
  createEmptyBatch,
  getOpenOutgoingDebtTotals,
  simulateDraftBatchReserveAvailability,
  type DraftBatchReserveIssue,
  type JBatch,
  type LockedOwnControlConfig,
} from '../../../../jurisdiction/machine/batch';

type ReserveCandidate =
  | {
      type: 'reserveToReserve';
      receivingEntity: string;
      tokenId: number;
      amount: bigint;
    }
  | {
      type: 'reserveToCollateral';
      receivingEntity: string;
      counterparty: string;
      tokenId: number;
      amount: bigint;
    }
  | {
      type: 'reserveToExternalToken';
      receivingEntity: string;
      tokenId: number;
      amount: bigint;
    };

function appendReserveToCollateral(
  batch: JBatch,
  candidate: Extract<ReserveCandidate, { type: 'reserveToCollateral' }>,
): number {
  const existingIndex = batch.reserveToCollateral.findIndex((op) =>
    op.receivingEntity === candidate.receivingEntity && op.tokenId === candidate.tokenId
  );
  if (existingIndex < 0) {
    batch.reserveToCollateral.push({
      tokenId: candidate.tokenId,
      receivingEntity: candidate.receivingEntity,
      pairs: [{ entity: candidate.counterparty, amount: candidate.amount }],
    });
    return batch.reserveToCollateral.length - 1;
  }
  const existing = batch.reserveToCollateral[existingIndex];
  if (!existing) throw new Error(`RESERVE_TO_COLLATERAL_MISSING:${existingIndex}`);
  const pair = existing.pairs.find((item) => item.entity === candidate.counterparty);
  if (pair) {
    // One pair is one uint256 on chain, so the sum has the bound of each deposit.
    if (pair.amount + candidate.amount > UINT256_MAX) throw new MalformedEntityFrameInputError('r2c', 'AMOUNT_OVERFLOW');
    pair.amount += candidate.amount;
  }
  else existing.pairs.push({ entity: candidate.counterparty, amount: candidate.amount });
  return existingIndex;
}

function appendCandidate(batch: JBatch, candidate: ReserveCandidate): number {
  if (candidate.type === 'reserveToCollateral') {
    return appendReserveToCollateral(batch, candidate);
  }
  const operations = batch[candidate.type];
  operations.push({
    receivingEntity: candidate.receivingEntity,
    tokenId: candidate.tokenId,
    amount: candidate.amount,
  });
  return operations.length - 1;
}

// A new transfer can invalidate a different operation later in the batch.
// Describe the simulated failure, including its own token and amount.
export const describeReserveIssue = (issue: DraftBatchReserveIssue): string => {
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
  lockedOwnControl?: LockedOwnControlConfig,
): DraftBatchReserveIssue | null {
  const batch = cloneJBatch(state.jBatchState?.batch ?? createEmptyBatch());
  const operationIndex = appendCandidate(batch, candidate);
  const simulation = simulateDraftBatchReserveAvailability(
    state.entityId,
    state.reserves,
    batch,
    getOpenOutgoingDebtTotals(state.outDebtsByToken),
    state.outDebtsByToken,
    lockedOwnControl,
  );
  const candidateIssue = simulation.issues.find((issue) =>
    issue.opType === candidate.type && issue.opIndex === operationIndex
  );
  return candidateIssue ?? simulation.issues[0] ?? null;
}
