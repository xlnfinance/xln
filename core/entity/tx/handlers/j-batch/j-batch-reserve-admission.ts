import { ordinaryCalls } from '../../../../jurisdiction/machine/batch/partition';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { EntityState } from '../../../types';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import {
  cloneJBatch,
  createEmptyBatch,
  getOpenOutgoingDebtTotals,
  simulateReserveSequence,
  type DraftBatchReserveIssue,
  type JBatch,
} from '../../../../jurisdiction/machine/batch';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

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

/** Put the candidate where the batch builder would, and return the affected row. */
const appendCandidate = (batch: JBatch, candidate: ReserveCandidate) => {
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

// A new transfer can invalidate a different operation later in the batch.
// Describe the simulated failure, including its own token and amount.
const describeReserveIssue = (issue: DraftBatchReserveIssue): string => {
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
): DraftBatchReserveIssue | null {
  const batch = cloneJBatch(state.jBatchState?.batch ?? createEmptyBatch());
  const row = appendCandidate(batch, candidate);
  // Each signed batch leaves before the draft. A later call cannot repay an earlier deficit.
  const calls = [...(state.jBatchState?.recoveryBatches ?? []), batch].flatMap(ordinaryCalls);
  let completed = 0;
  const { issues } = simulateReserveSequence(
    state.entityId,
    state.reserves,
    calls,
    getOpenOutgoingDebtTotals(state.outDebtsByToken),
    state.outDebtsByToken,
    undefined,
    () => { completed++; },
  );
  // Indexes restart in every call. ordinaryCalls preserves the rows, including a merged collateral deposit.
  const failed = calls[completed];
  return issues.find(issue =>
    issue.opType === candidate.type && failed?.[candidate.type][issue.opIndex] === row
  ) ?? issues[0] ?? null;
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
