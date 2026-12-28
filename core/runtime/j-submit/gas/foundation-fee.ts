import { chargeable, feeOperations, FOUNDATION, mayChargeMove, MIN_BATCH_FEE_OPS } from '../../../jurisdiction/machine/batch/fee';
import type { EntityState } from '../../../entity/types';
import { ordinaryCalls } from '../../../jurisdiction/machine/batch/partition';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import {
  getOpenOutgoingDebtTotals,
  simulateReserveSequence,
  spendableReserve,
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
  mayChargeMove: boolean;
  exempt?: boolean;
  maxFeeByToken: Map<number, bigint>;
  blocked?: 'active-debt' | 'reserve';
  reserveChanges: Map<number, bigint>;
};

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
  const draft = { entityId, height, charges, exempt, maxFeeByToken, reserveChanges, mayChargeMove: mayChargeMove(entityId, batch) };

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
const activeUnit = (config: FeeSchedule, blockTime: bigint) => {
  const pending = config.effectiveAt !== 0n && blockTime >= config.effectiveAt;
  return {
    tokenId: Number(pending ? config.pendingTokenId : config.feeTokenId),
    amount: pending ? config.pendingAmount : config.feeAmount,
  };
};

export const estimateFoundationFee = (draft: Draft, config: FeeSchedule, blockTime: bigint) => {
  const { tokenId, amount: unitFee } = activeUnit(config, blockTime);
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

export type FoundationPrice = {
  estimate: ReturnType<typeof estimateFoundationFee> | 'unavailable';
  /** The active fee for one qualifying call, even when the current draft still costs zero. */
  unit?: ReturnType<typeof activeUnit>;
};

export const readFoundationQuote = async (adapter: JAdapter, draft: Draft): Promise<FoundationPrice> => {
  const block = await adapter.provider.getBlock('latest');
  if (!block) return { estimate: 'unavailable' };
  const atBlock = { blockTag: block.number };
  const threshold = await adapter.depository.MIN_BATCH_FEE_OPS(atBlock);
  if (threshold !== BigInt(MIN_BATCH_FEE_OPS)) return { estimate: 'unavailable' };
  if (!draft.mayChargeMove) return { estimate: null };
  const config = await adapter.depository.batchFeeConfig(atBlock);
  return projectFoundationPrice(draft, config, BigInt(block.timestamp));
};

export const projectFoundationPrice = (draft: Draft, config: FeeSchedule, time: bigint): FoundationPrice => {
  const unit = activeUnit(config, time);
  return {
    estimate: estimateFoundationFee(draft, config, time),
    ...(draft.mayChargeMove && unit.amount ? { unit } : {}),
  };
};

export const readFoundationFee = async (adapter: JAdapter, draft: Draft) =>
  (await readFoundationQuote(adapter, draft)).estimate;
