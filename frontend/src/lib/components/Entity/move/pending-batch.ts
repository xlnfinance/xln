import type { JBatch } from '@xln/core/node/api/public/runtime-module';
import { ordinaryCalls } from '@xln/core/jurisdiction/machine/batch/partition';
import { simulateReserveSequence, type DraftBatchReserveIssue } from '@xln/core/jurisdiction/machine/batch/reserve-simulation';

export type PendingBatchMode = 'draft' | 'sent' | null;

export type PendingBatchState = {
  draftCount: number;
  sentCount: number;
  count: number;
  mode: PendingBatchMode;
  hasDraftBatch: boolean;
  hasSentBatch: boolean;
  previewBatch: JBatch | null;
};

export function countBatchOps(batch: JBatch | null | undefined): number {
  if (!batch) return 0;
  return (batch.reserveToCollateral?.length || 0) +
    (batch.collateralToReserve?.length || 0) +
    (batch.settlements?.length || 0) +
    (batch.reserveToReserve?.length || 0) +
    (batch.disputeStarts?.length || 0) +
    (batch.counterDisputes?.length || 0) +
    (batch.disputeFinalizations?.length || 0) +
    (batch.externalTokenToReserve?.length || 0) +
    (batch.reserveToExternalToken?.length || 0) +
    (batch.revealSecrets?.length || 0) +
    (batch.hashLadderRegistrations?.length || 0);
}

export function buildPendingBatchState(jBatchState: {
  batch?: JBatch | null;
  sentBatch?: { batch?: JBatch | null } | null;
} | null | undefined): PendingBatchState {
  const draftBatch = jBatchState?.batch || null;
  const sentBatch = jBatchState?.sentBatch?.batch || null;
  const draftCount = countBatchOps(draftBatch);
  const sentCount = countBatchOps(sentBatch);
  const mode: PendingBatchMode = draftCount > 0 ? 'draft' : sentCount > 0 ? 'sent' : null;
  return {
    draftCount,
    sentCount,
    count: draftCount > 0 ? draftCount : sentCount,
    mode,
    hasDraftBatch: draftCount > 0,
    hasSentBatch: sentCount > 0,
    previewBatch: mode === 'draft' ? draftBatch : mode === 'sent' ? sentBatch : null,
  };
}

export function canBroadcastPendingBatch(state: Pick<PendingBatchState, 'hasDraftBatch' | 'hasSentBatch'>, reserveIssue: unknown): boolean {
  return state.hasDraftBatch && !state.hasSentBatch && !reserveIssue;
}

type PendingBatchReserveOptions = {
  entityId: string;
  batch: JBatch | null | undefined;
  onchainReserves: Map<number, bigint>;
  openDebtByToken: Map<number, bigint>;
  outDebtsByToken?: Parameters<typeof simulateReserveSequence>[4];
};

/** Broadcast and Move share one projection, including debt already paid or forgiven by the draft. */
export function projectPendingBatchReserves(options: PendingBatchReserveOptions) {
  const entityId = String(options.entityId || '').trim().toLowerCase();
  const simulation = entityId && options.batch ? simulateReserveSequence(
    entityId,
    options.onchainReserves,
    ordinaryCalls(options.batch),
    options.openDebtByToken,
    options.outDebtsByToken,
  ) : null;
  const outstanding = simulation?.outgoingDebtByToken ?? options.openDebtByToken;
  return {
    issue: simulation?.issues[0] ?? null,
    reserveDelta: (tokenId: number) => simulation
      ? (simulation.reservesByToken.get(tokenId) ?? 0n) - (options.onchainReserves.get(tokenId) ?? 0n)
      : 0n,
    outgoingDebt: (tokenId: number) => outstanding.get(tokenId) ?? 0n,
    reserveToReserveCaps: simulation?.reserveToReserveCaps,
  };
}

export function getPendingBatchReserveIssue(options: PendingBatchReserveOptions): DraftBatchReserveIssue | null {
  return projectPendingBatchReserves(options).issue;
}
