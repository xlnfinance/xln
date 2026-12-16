/**
 * Settlement Operations Compiler
 *
 * Compiles typed SettlementOp[] into SettlementDiff[] for on-chain execution.
 * All ops are from the PROPOSER's perspective (the entity that created/last-modified the workspace).
 *
 * Conservation law: leftDiff + rightDiff + collateralDiff = 0 for every diff.
 * ondeltaDiff tracks left's share change (left operations change ondelta, right don't).
 *
 * Reference: types.ts SettlementOp / SettlementDiff
 */

import type { AccountReplica, DebtForgiveness, SettlementOp, SettlementDiff } from '../../types/account';
import { asTokenId, type TokenId } from '../units';
import { UINT256_MAX } from '../boundary/integer-ranges';

const MAX_SETTLEMENT_DIFFS = 32;
const MAX_SETTLEMENT_FORGIVENESS_IDS = 32;
const MAX_CREATED_SEQ = (1n << 192n) - 1n;

export const assertSettlementTokenId = (value: unknown, context: string): TokenId =>
  asTokenId(value, `SETTLEMENT_TOKEN_INVALID:${context}`);

/**
 * Cooperative settlement and both sides' dispute proofs share the Account
 * contract nonce. Every bilateral replica therefore chooses above every
 * locally-known signed proof, not merely above its own signing cursor.
 */
export class AccountNonceExhaustedError extends Error {
  constructor(value: number) {
    super(`SETTLEMENT_NONCE_EXHAUSTED:${String(value)}`);
    this.name = 'AccountNonceExhaustedError';
  }
}

/**
 * Court._requireCooperativeAccountNonce rejects nonce >= Number.MAX_SAFE_INTEGER - 1
 * so the top safe integer slot remains strictly reserved for emergency dispute exit.
 */
export const isExecutableAccountNonce = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER - 1;

const assertSettlementNonceCursor = (value: number): number => {
  if (!isExecutableAccountNonce(value)) throw new AccountNonceExhaustedError(value);
  return value;
};

export const getMinimumSafeSettlementNonce = (account: AccountReplica): number =>
  assertSettlementNonceCursor(Math.max(
    Number(account.state.jNonce ?? 0) + 1,
    Number(account.proofHeader?.nextProofNonce ?? 0),
    Number(account.currentDisputeProofNonce ?? 0) + 1,
    Number(account.counterpartyDisputeProofNonce ?? 0) + 1,
  ));

// `nextProofNonce` is already the first unused bilateral proof nonce; adding 1
// skipped a nonce on one replica and diverged settlement Hanko signatures.
export const getNextSettlementNonce = (account: AccountReplica): number =>
  getMinimumSafeSettlementNonce(account);

const assertSignedMovement = (value: bigint, field: keyof Omit<SettlementDiff, 'tokenId'>, tokenId: number): void => {
  if (value < -UINT256_MAX || value > UINT256_MAX) {
    throw new Error(`SETTLEMENT_SIGNED_AMOUNT_RANGE:${field}:token=${tokenId}`);
  }
};

const assertContractExecutableDiff = (diff: SettlementDiff): void => {
  assertSignedMovement(diff.leftDiff, 'leftDiff', diff.tokenId);
  assertSignedMovement(diff.rightDiff, 'rightDiff', diff.tokenId);
  assertSignedMovement(diff.collateralDiff, 'collateralDiff', diff.tokenId);
  assertSignedMovement(diff.ondeltaDiff, 'ondeltaDiff', diff.tokenId);
  const sum = diff.leftDiff + diff.rightDiff + diff.collateralDiff;
  if (sum !== 0n) {
    throw new Error(
      `SETTLEMENT_INVARIANT_VIOLATION: leftDiff(${diff.leftDiff}) + rightDiff(${diff.rightDiff}) + collateralDiff(${diff.collateralDiff}) = ${sum} !== 0 for tokenId ${diff.tokenId}`,
    );
  }
};

const ensureTokenDiff = (diffMap: Map<number, SettlementDiff>, tokenId: number): SettlementDiff => {
  const existing = diffMap.get(tokenId);
  if (existing) return existing;
  const created: SettlementDiff = { tokenId, leftDiff: 0n, rightDiff: 0n, collateralDiff: 0n, ondeltaDiff: 0n };
  diffMap.set(tokenId, created);
  return created;
};

const compileForgivenessOp = (
  op: Extract<SettlementOp, { type: 'forgive' }>,
  index: number,
  forgivenSlots: Set<string>,
): DebtForgiveness => {
  if (typeof op.leftIsDebtor !== 'boolean') {
    throw new Error(`SETTLEMENT_FORGIVENESS_SIDE_INVALID:op=${index}`);
  }
  if (!Number.isSafeInteger(op.debtIndex) || op.debtIndex < 0) {
    throw new Error(`SETTLEMENT_FORGIVENESS_INDEX_INVALID:${String(op.debtIndex)}`);
  }
  if (typeof op.createdSeq !== 'bigint' || op.createdSeq < 0n || op.createdSeq > MAX_CREATED_SEQ) {
    throw new Error(`SETTLEMENT_FORGIVENESS_SEQ_INVALID:${String(op.createdSeq)}`);
  }
  const slotKey = `${op.leftIsDebtor ? 'L' : 'R'}:${op.tokenId}:${op.debtIndex}`;
  if (forgivenSlots.has(slotKey)) {
    throw new Error(`SETTLEMENT_DUPLICATE_FORGIVENESS_SLOT:${op.leftIsDebtor}:${op.tokenId}:${op.debtIndex}`);
  }
  forgivenSlots.add(slotKey);
  return { leftIsDebtor: op.leftIsDebtor, tokenId: op.tokenId, debtIndex: op.debtIndex, createdSeq: op.createdSeq };
};

const applySettlementMovementOp = (
  diff: SettlementDiff,
  op: Exclude<SettlementOp, { type: 'forgive' }>,
  proposerIsLeft: boolean,
): void => {
  switch (op.type) {
    case 'rawDiff':
      diff.leftDiff += op.leftDiff;
      diff.rightDiff += op.rightDiff;
      diff.collateralDiff += op.collateralDiff;
      diff.ondeltaDiff += op.ondeltaDiff;
      return;
    case 'r2c':
      diff.collateralDiff += op.amount;
      if (proposerIsLeft) {
        diff.leftDiff -= op.amount;
        diff.ondeltaDiff += op.amount;
      } else {
        diff.rightDiff -= op.amount;
      }
      return;
    case 'c2r':
      diff.collateralDiff -= op.amount;
      if (proposerIsLeft) {
        diff.leftDiff += op.amount;
        diff.ondeltaDiff -= op.amount;
      } else {
        diff.rightDiff += op.amount;
      }
      return;
    case 'r2r':
      if (proposerIsLeft) {
        diff.leftDiff -= op.amount;
        diff.rightDiff += op.amount;
      } else {
        diff.rightDiff -= op.amount;
        diff.leftDiff += op.amount;
      }
      return;
    default: {
      const unknownRecord: Record<string, unknown> = op;
      throw new Error(
        `SETTLEMENT_UNKNOWN_OP_TYPE: type=${String(unknownRecord['type'] ?? 'unknown')} tokenId=${String(unknownRecord['tokenId'] ?? 'unknown')}`,
      );
    }
  }
};

/**
 * Compile typed settlement operations into canonical diffs.
 */
export function compileOps(
  ops: SettlementOp[],
  proposerIsLeft: boolean,
): { diffs: SettlementDiff[]; forgiveDebts: DebtForgiveness[] } {
  const diffMap = new Map<number, SettlementDiff>();
  const forgiveDebts: DebtForgiveness[] = [];
  const forgivenSlots = new Set<string>();

  for (const [index, op] of ops.entries()) {
    assertSettlementTokenId(op.tokenId, `op=${index}`);
    if (op.type === 'forgive') {
      forgiveDebts.push(compileForgivenessOp(op, index, forgivenSlots));
    } else {
      applySettlementMovementOp(ensureTokenDiff(diffMap, op.tokenId), op, proposerIsLeft);
    }
  }

  const diffs = Array.from(diffMap.values());
  for (const diff of diffs) assertContractExecutableDiff(diff);
  if (diffs.length > MAX_SETTLEMENT_DIFFS) {
    throw new Error(`SETTLEMENT_DIFF_LIMIT_EXCEEDED:${diffs.length}:${MAX_SETTLEMENT_DIFFS}`);
  }
  if (forgiveDebts.length > MAX_SETTLEMENT_FORGIVENESS_IDS) {
    throw new Error(`SETTLEMENT_FORGIVENESS_LIMIT_EXCEEDED:${forgiveDebts.length}:${MAX_SETTLEMENT_FORGIVENESS_IDS}`);
  }
  return { diffs, forgiveDebts };
}

/**
 * Check if a settlement diff is safe for the user to auto-approve.
 * Used by hub C→R withdrawals — user auto-approves if hub only withdraws from hub's share.
 */
export function userAutoApprove(diff: SettlementDiff, iAmLeft: boolean): boolean {
  const myReserveDiff = iAmLeft ? diff.leftDiff : diff.rightDiff;
  const myCollateralShareDiff = iAmLeft ? diff.ondeltaDiff : diff.collateralDiff - diff.ondeltaDiff;
  if (myReserveDiff < 0n) return false;
  // `ondelta` is left's collateral share; right owns the remainder. Every
  // negative own-share delta requires an explicit signature even if collateralDiff=0.
  return myCollateralShareDiff >= 0n;
}
