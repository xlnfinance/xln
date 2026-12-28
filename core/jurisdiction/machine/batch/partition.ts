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

// abi.encode(Batch) starts with a tuple offset and one offset and length per array (Types.sol).
const WORD_BYTES = 32;
const EMPTY_BATCH_WORDS = 1 + 2 * Object.keys(createEmptyBatch()).length;

/** A remote wallet gets the padded length only. A real signature always supplies its own length. */
export const signatureWords = (row: { sig: string; signatureWords?: number }): number =>
  row.sig === '[redacted]' ? row.signatureWords ?? 0 : Math.ceil(Math.max(0, (row.sig?.length ?? 0) - 2) / (2 * WORD_BYTES));

function rowAt<T>(rows: readonly T[], index: number): T {
  const row = rows[index];
  if (row === undefined) throw new Error('J_BATCH_MISSING_OPERATION');
  return row;
}

/** Dynamic rows include their array offset, tuple head and one length per dynamic field. */
const ordinaryRowWords = (batch: JBatch, family: typeof ORDINARY_FAMILIES[number], index: number): number => {
  switch (family) {
    case 'externalTokenToReserve': return 6;
    case 'reserveToReserve':
    case 'reserveToExternalToken': return 3;
    case 'collateralToReserve': return 1 + 5 + 1 + signatureWords(rowAt(batch[family], index));
    case 'reserveToCollateral': return 1 + 3 + 1 + 2 * rowAt(batch[family], index).pairs.length;
    case 'settlements': {
      const row = rowAt(batch[family], index);
      // A diff has a token and four two-word SignedAmounts. A forgiveness has four fields.
      return 1 + 6 + 3 + 9 * (row.diffs?.length ?? 0) + 4 * (row.forgiveDebts?.length ?? 0) + signatureWords(row);
    }
  }
};

/**
 * Moves that came back to a full draft can exceed one contract batch. After the first one that does not fit all others
 * wait too, so that money comes in before it is spent.
 */
export const cutOrdinaryToContractLimits = (selected: JBatch, remainder: JBatch): void => {
  const limits = J_BATCH_CONTRACT_LIMITS;
  let words = limits.maxEncodedBatchBytes / WORD_BYTES - EMPTY_BATCH_WORDS;
  let pairs = 0;
  let room: number = limits.maxTotalOps;
  for (const family of ORDINARY_FAMILIES) {
    const count = selected[family].length;
    let keep = 0;
    while (keep < count && room > 0) {
      if (family === 'settlements' && keep >= limits.maxSettlements) break;
      if (family === 'reserveToCollateral') {
        pairs += rowAt(selected[family], keep).pairs.length;
        if (pairs > limits.maxReserveToCollateralPairsTotal) break;
      }
      const cost = ordinaryRowWords(selected, family, keep);
      if (cost > words) break;
      words -= cost;
      room--;
      keep++;
    }
    if (keep < count) {
      if (room === limits.maxTotalOps) throw new Error('J_BATCH_ORDINARY_OPERATION_EXCEEDS_CALL_LIMIT');
      room = 0;
    }
    moveOps(selected, remainder, family, keep);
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
    calls.push(current);
    current = rest;
  }
  return calls;
};
