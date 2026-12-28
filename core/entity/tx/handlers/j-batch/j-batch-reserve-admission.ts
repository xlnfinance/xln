import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { EntityState } from '../../../types';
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

type Deposit = Extract<ReserveCandidate, { type: 'reserveToCollateral' }>;

/** One pair is one uint256 on chain, so the sum of its deposits has the bound of each. */
export const depositFitsPair = (batch: JBatch | undefined, deposit: Omit<Deposit, 'type'>): boolean => {
  const pairs = batch?.reserveToCollateral.find(op =>
    op.receivingEntity === deposit.receivingEntity && op.tokenId === deposit.tokenId)?.pairs;
  return (pairs?.find(pair => pair.entity === deposit.counterparty)?.amount ?? 0n) + deposit.amount <= UINT256_MAX;
};

function appendReserveToCollateral(
  batch: JBatch,
  candidate: Deposit,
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
  if (pair) pair.amount += candidate.amount;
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
  if (issue.blockedByActiveDebt) {
    return `❌ Active debt remains after the reserve sweep for token ${issue.tokenId} (${issue.opType}[${issue.opIndex}])`;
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
  let operationIndex = appendCandidate(batch, candidate);
  // Batches that were signed and wait to leave spend the same reserve first.
  for (const signed of [...(state.jBatchState?.recoveryBatches ?? [])].reverse()) {
    operationIndex += signed[candidate.type].length;
    batch.reserveToReserve.unshift(...signed.reserveToReserve);
    batch.reserveToCollateral.unshift(...signed.reserveToCollateral);
    batch.collateralToReserve.unshift(...signed.collateralToReserve);
    batch.settlements.unshift(...signed.settlements);
    batch.reserveToExternalToken.unshift(...signed.reserveToExternalToken);
    batch.externalTokenToReserve.unshift(...signed.externalTokenToReserve);
  }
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
