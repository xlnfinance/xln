import type { EntityState } from '../../../entity/types';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import {
  getOpenOutgoingDebtTotals,
  simulateReserveSequence,
  spendableReserve,
  type JBatch,
} from '../../../jurisdiction/machine/batch';

type FeeSchedule = {
  feeTokenId: bigint;
  feeAmount: bigint;
  pendingTokenId: bigint;
  pendingAmount: bigint;
  effectiveAt: bigint;
};

type Draft = {
  entityId: string;
  height: number;
  charges: number;
  exempt?: boolean;
  maxFeeByToken: Map<number, bigint>;
  blocked?: 'active-debt' | 'reserve';
  reserveChanges: Map<number, bigint>;
};

const MIN_BATCH_FEE_OPS = 6;
const FOUNDATION = '0x' + '0'.repeat(63) + '1';

const feeOperations = (batch: JBatch) =>
  batch.reserveToReserve.length + batch.reserveToCollateral.length +
  batch.collateralToReserve.length + batch.settlements.length;

/** Use the same partition as submission. Deadline and dispute calls never pay this fee. */
const ordinaryCalls = (batch: JBatch): JBatch[] => {
  const calls: JBatch[] = [];
  let queue: Parameters<typeof nextBroadcast>[0] = { batch };
  for (;;) {
    // nowSec controls only dispute finalizations. They never share slots with ordinary rows.
    const next = nextBroadcast(queue, Number.MAX_SAFE_INTEGER, false);
    if (!next) return calls;
    if (next.batchClass === 'ordinary') calls.push(next.selected);
    queue = { batch: next.draft, recoveryBatches: next.recoveryBatches };
  }
};

const chargeable = (batch: JBatch) => feeOperations(batch) >= MIN_BATCH_FEE_OPS;

/** Copy the projections before releasing the read lease. A later credit cannot fund an earlier fee. */
export const foundationDraft = (
  state: Pick<EntityState, 'entityId' | 'height' | 'jBatchState' | 'reserves' | 'outDebtsByToken'>,
  batch = state.jBatchState?.batch,
): Draft | null => {
  const { entityId, height } = state;
  if (!batch) return null;
  const rows = feeOperations(batch);
  if (!rows && !batch.reserveToExternalToken.length) return null;
  const exempt = entityId === FOUNDATION || !rows;
  // Every call must settle its own reserve deficit, including calls below the fee threshold.
  const calls = ordinaryCalls(batch);
  const charges = exempt ? 0 : calls.filter(chargeable).length;
  const maxFeeByToken = new Map<number, bigint>();
  const reserveChanges = new Map<number, bigint>();
  const draft = { entityId, height, charges, exempt, maxFeeByToken, reserveChanges };

  // At each boundary, the sum of fees due so far must fit the remaining spendable reserve.
  // Tokens absent at the first charge can never be used, even if credited later.
  let due = 0n;
  const result = simulateReserveSequence(
    entityId, state.reserves, calls, getOpenOutgoingDebtTotals(state.outDebtsByToken), state.outDebtsByToken,
    undefined, (call, { reservesByToken, outgoingDebtByToken }) => {
      if (!charges) return;
      if (chargeable(call)) {
        due++;
        if (due === 1n) {
          for (const [id, amount] of reservesByToken) maxFeeByToken.set(id, amount);
        }
      }
      for (const [id, cap] of maxFeeByToken) {
        const available = spendableReserve(reservesByToken, outgoingDebtByToken, id) / due;
        if (available < cap) maxFeeByToken.set(id, available);
      }
    },
  );
  const issue = result.issues[0];
  if (issue) return { ...draft, blocked: issue.blockedByActiveDebt ? 'active-debt' : 'reserve' };
  if (exempt) return null;
  if (!charges) return draft;
  for (const id of new Set([...state.reserves.keys(), ...result.reservesByToken.keys()])) {
    const delta = (result.reservesByToken.get(id) ?? 0n) - (state.reserves.get(id) ?? 0n);
    if (delta) reserveChanges.set(id, delta);
  }
  return draft;
};

/** Mirrors DepositoryOps._materializeBatchFee at the observed block, including a pending reduction to zero. */
export const estimateFoundationFee = (draft: Draft, config: FeeSchedule, blockTime: bigint) => {
  const pending = config.effectiveAt !== 0n && blockTime >= config.effectiveAt;
  const tokenId = Number(pending ? config.pendingTokenId : config.feeTokenId);
  const unitFee = pending ? config.pendingAmount : config.feeAmount;
  const amount = BigInt(draft.charges) * unitFee;
  const cannotCover = (id: number, fee: bigint) => !draft.blocked && (draft.maxFeeByToken.get(id) ?? 0n) < fee;
  const upcoming = config.effectiveAt > blockTime && draft.charges > 0 ? {
    tokenId: Number(config.pendingTokenId),
    amount: BigInt(draft.charges) * config.pendingAmount,
    effectiveAtMs: Number(config.effectiveAt) * 1_000,
    insufficient: cannotCover(Number(config.pendingTokenId), config.pendingAmount),
  } : undefined;
  if (!amount && !upcoming) return null;
  const changes = new Map(draft.reserveChanges);
  if (amount && !draft.blocked) changes.set(tokenId, (changes.get(tokenId) ?? 0n) - amount);
  const insufficient = cannotCover(tokenId, unitFee);
  return { tokenId, amount, insufficient, ...(draft.blocked ? { blocked: draft.blocked } : {}), ...(upcoming ? { upcoming } : {}), changes: Array.from(changes, ([id, delta]) => ({ tokenId: id, delta })) };
};

export const readFoundationFee = async (adapter: JAdapter, draft: Draft) => {
  const block = await adapter.provider.getBlock('latest');
  if (!block) return 'unavailable' as const;
  // Only quote a zero fee for a small batch if the connected contract agrees on the threshold.
  const atBlock = { blockTag: block.number };
  const threshold = await adapter.depository.MIN_BATCH_FEE_OPS(atBlock);
  if (threshold !== BigInt(MIN_BATCH_FEE_OPS)) return 'unavailable' as const;
  if (!draft.charges) return null;
  const config = await adapter.depository.batchFeeConfig(atBlock);
  return estimateFoundationFee(draft, config, BigInt(block.timestamp));
};
