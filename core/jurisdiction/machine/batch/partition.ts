import { J_BATCH_CONTRACT_LIMITS } from './limits';
import type { JBatch } from './types';

/**
 * Create empty batch (2019src.txt line 3368)
 */
export function createEmptyBatch(): JBatch {
  return {
    reserveToReserve: [],
    reserveToCollateral: [],
    collateralToReserve: [],
    settlements: [],
    disputeStarts: [],
    counterDisputes: [],
    disputeFinalizations: [], // Match Solidity: FinalDisputeProof[]
    externalTokenToReserve: [],
    reserveToExternalToken: [],
    revealSecrets: [],
    hashLadderRegistrations: [],
  };
}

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

/**
 * Moves that came back to a full draft can exceed one contract batch. After the first one that does not fit all others
 * wait too, so that money comes in before it is spent.
 */
export const cutOrdinaryToContractLimits = (selected: JBatch, remainder: JBatch): void => {
  const limits = J_BATCH_CONTRACT_LIMITS;
  let pairs = 0;
  const overflow = selected.reserveToCollateral.findIndex(
    op => (pairs += op.pairs.length) > limits.maxReserveToCollateralPairsTotal,
  );
  let room: number = limits.maxTotalOps;
  for (const family of ORDINARY_FAMILIES) {
    const count = selected[family].length;
    const most = family === 'settlements' ? limits.maxSettlements
      : family === 'reserveToCollateral' && overflow >= 0 ? overflow : count;
    const keep = Math.min(room, most);
    moveOps(selected, remainder, family, keep);
    room = keep < count ? 0 : room - count;
  }
};

/**
 * A balance can pay back flash credit only within the call that opened it.
 * Disputes and deadlines travel separately and do not use ordinary slots.
 * Copy the arrays, keeping the original draft and operations untouched.
 */
export const ordinaryCalls = (batch: JBatch): JBatch[] => {
  const calls: JBatch[] = [];
  let current = createEmptyBatch();
  const copyRows = <F extends typeof ORDINARY_FAMILIES[number]>(family: F) => {
    current[family] = batch[family].slice() as JBatch[F];
  };
  ORDINARY_FAMILIES.forEach(copyRows);
  while (ORDINARY_FAMILIES.some(family => current[family].length)) {
    const rest = createEmptyBatch();
    cutOrdinaryToContractLimits(current, rest);
    if (!ORDINARY_FAMILIES.some(family => current[family].length)) {
      throw new Error('J_BATCH_ORDINARY_OPERATION_EXCEEDS_CALL_LIMIT');
    }
    calls.push(current);
    current = rest;
  }
  return calls;
};
