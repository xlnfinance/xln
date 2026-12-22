/**
 * J-Batch Aggregator System
 *
 * Accumulates entity operations into batches for atomic on-chain submission.
 * Pattern from 2019src.txt lines 3309-3399 (sharedState.batch aggregation)
 *
 * Design:
 * - Each entity accumulates operations in their jBatch
 * - Server periodically broadcasts batches (every 5s or when full)
 * - Batch is cleared after successful submission
 * - Failed batches are retried (with exponential backoff)
 */
import { isValidEntityId, toEntityId } from '../../../protocol/identity';
import { isTokenId } from '../../../protocol/units';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { ethers } from 'ethers';
import { compareEntityIds } from '../../../entity/id';
import { createStructuredLogger, shortHash, shortId } from '../../../support/logger';
import { PROOF_BODY_ABI } from '../../../protocol/dispute/proof-body';
import {
  J_BATCH_CONTRACT_LIMITS,
  requireArrayRoom,
  requireBatchRoom,
} from './limits';
import type {
  HashLadderRegistration,
  JBatch,
  JBatchState,
  SettlementBatchOp,
} from './types';
import { abiEncodeJBatch } from './codec';

export type {
  HashLadderRegistration,
  JBatch,
  JBatchState,
  OptionalDisputeArgumentWarning,
  SentJBatch,
} from './types';
export {
  J_BATCH_CONTRACT_LIMITS,
  assertDisputeArgumentsWithinContractLimits,
  assertDisputeProofBodyWithinContractLimits,
  assertJBatchWithinContractLimits,
  batchOpCount,
  getJBatchContractLimitIssue,
  hasReserveToCollateralRoom,
  sanitizeOptionalDisputeArgument,
  sanitizeOptionalDisputeStarterArgumentPair,
  scheduledBatchRoom,
} from './limits';
export {
  computeBatchHankoHash,
  decodeJBatch,
  encodeJBatch,
  encodedJBatchBytes,
  materializeAbiValue,
} from './codec';

const jBatchLog = createStructuredLogger('j.batch');
const PROOF_BODY_PARAM = ethers.ParamType.from(PROOF_BODY_ABI);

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

/**
 * J batches contain only plain objects, arrays, strings, booleans and BigInts.
 * A clone failure is corruption and must stop the frame. A hand-maintained
 * omission would silently skip the next Solidity field and sign different
 * bytes from those submitted on-chain.
 */
export const cloneJBatch = (batch: JBatch): JBatch => structuredClone(batch);

export function summarizeBatch(batch: JBatch): Record<string, unknown> {
  const sample = <T>(arr: T[]) => (arr.length > 0 ? arr[0] : null);
  return {
    reserveToReserve: { count: batch.reserveToReserve.length, sample: sample(batch.reserveToReserve) },
    reserveToCollateral: { count: batch.reserveToCollateral.length, sample: sample(batch.reserveToCollateral) },
    settlements: {
      count: batch.settlements.length,
      sample: batch.settlements.length
        ? {
            left: batch.settlements[0]?.leftEntity,
            right: batch.settlements[0]?.rightEntity,
            diffs: batch.settlements[0]?.diffs.length ?? 0,
            forgive: batch.settlements[0]?.forgiveDebts.length ?? 0,
            sigLen: batch.settlements[0]?.sig?.length ?? 0,
          }
        : null,
    },
    disputeStarts: { count: batch.disputeStarts.length, sample: sample(batch.disputeStarts) },
    counterDisputes: { count: batch.counterDisputes.length, sample: sample(batch.counterDisputes) },
    disputeFinalizations: { count: batch.disputeFinalizations.length, sample: sample(batch.disputeFinalizations) },
    externalTokenToReserve: {
      count: batch.externalTokenToReserve.length,
      sample: sample(batch.externalTokenToReserve),
    },
    reserveToExternalToken: {
      count: batch.reserveToExternalToken.length,
      sample: sample(batch.reserveToExternalToken),
    },
    revealSecrets: { count: batch.revealSecrets.length, sample: sample(batch.revealSecrets) },
    hashLadderRegistrations: {
      count: batch.hashLadderRegistrations.length,
      sample: sample(batch.hashLadderRegistrations),
    },
  };
}

export function preflightBatchForE2(entityId: string, batch: JBatch): string[] {
  const issues: string[] = [];
  const normalizedEntityId = toEntityId(entityId);

  const zeroEntity = '0x0000000000000000000000000000000000000000000000000000000000000000';
  for (const op of batch.externalTokenToReserve) {
    const target = op.entity ? toEntityId(op.entity) : zeroEntity;
    if (target !== zeroEntity && target !== normalizedEntityId) {
      issues.push(`externalTokenToReserve entity mismatch: ${target.slice(-4)} != ${normalizedEntityId.slice(-4)}`);
    }
  }

  for (const op of batch.revealSecrets) {
    if (!op.transformer || op.transformer === '0x0000000000000000000000000000000000000000') {
      issues.push(`revealSecrets transformer=0`);
    }
  }

  // NOTE: R2R to self is allowed for minting operations (browservm debugFundReserves)
  // The contract will handle actual validation - no preflight check needed here

  for (const s of batch.settlements) {
    if (compareEntityIds(toEntityId(s.leftEntity), toEntityId(s.rightEntity)) >= 0) {
      issues.push(`settlement left>=right: ${s.leftEntity.slice(-4)} >= ${s.rightEntity.slice(-4)}`);
    }
    const hasChanges = s.diffs.length > 0 || s.forgiveDebts.length > 0;
    if (hasChanges && (!s.sig || s.sig === '0x')) {
      issues.push(`settlement missing sig: ${s.leftEntity.slice(-4)}↔${s.rightEntity.slice(-4)}`);
    }
  }

  for (const f of batch.disputeFinalizations) {
    const finalProofbodyHash = ethers
      .keccak256(ethers.AbiCoder.defaultAbiCoder().encode([PROOF_BODY_PARAM], [f.finalProofbody]))
      .toLowerCase();
    const initialProofbodyHash = String(f.initialProofbodyHash || '').toLowerCase();
    if (f.sig && f.sig !== '0x') {
      const initialNonce = typeof f.initialNonce === 'bigint' ? f.initialNonce : BigInt(f.initialNonce);
      const finalNonce = typeof f.finalNonce === 'bigint' ? f.finalNonce : BigInt(f.finalNonce);
      if (initialNonce >= finalNonce) {
        issues.push(`dispute finalization nonce order (${f.counterentity.slice(-4)})`);
      }
    }
    if ((!f.sig || f.sig === '0x') && finalProofbodyHash !== initialProofbodyHash) {
      issues.push(
        `unilateral dispute finalization proof hash mismatch (${f.counterentity.slice(-4)}): ` +
          `initial=${initialProofbodyHash.slice(0, 10)} final=${finalProofbodyHash.slice(0, 10)}`,
      );
    }
  }

  return issues;
}

/**
 * Compute the net reserve delta already queued in the current draft batch for one entity/token.
 * Earlier incoming ops in the same batch must be spendable by later outgoing ops.
 */
export function getDraftBatchReserveDelta(entityId: string, batch: JBatch | null | undefined, tokenId: number): bigint {
  if (!batch) return 0n;

  const normalizedEntityId = toEntityId(entityId);
  let delta = 0n;

  for (const op of batch.externalTokenToReserve) {
    const target = op.entity ? toEntityId(op.entity) : normalizedEntityId;
    if (target === normalizedEntityId && op.internalTokenId === tokenId) {
      delta += op.amount;
    }
  }

  for (const op of batch.collateralToReserve) {
    if (op.tokenId === tokenId) {
      delta += op.amount;
    }
  }

  for (const settlement of batch.settlements) {
    for (const diff of settlement.diffs) {
      if (diff.tokenId !== tokenId) continue;
      if (toEntityId(settlement.leftEntity) === normalizedEntityId) {
        delta += diff.leftDiff;
      } else if (toEntityId(settlement.rightEntity) === normalizedEntityId) {
        delta += diff.rightDiff;
      }
    }
  }

  for (const op of batch.reserveToReserve) {
    if (op.tokenId !== tokenId) continue;
    delta -= op.amount;
    if (toEntityId(op.receivingEntity) === normalizedEntityId) {
      delta += op.amount;
    }
  }

  for (const op of batch.reserveToExternalToken) {
    if (op.tokenId === tokenId) {
      delta -= op.amount;
    }
  }

  for (const op of batch.reserveToCollateral) {
    if (op.tokenId !== tokenId) continue;
    for (const pair of op.pairs) {
      delta -= pair.amount;
    }
  }

  return delta;
}

export {
  draftFreeReserves,
  getOpenOutgoingDebtTotals,
  simulateDraftBatchReserveAvailability,
  type LockedOwnControlConfig,
} from './reserve-simulation';
export type { DraftBatchReserveIssue } from './reserve-simulation';

/**
 * Initialize jBatch state for entity
 */
export function initJBatch(): JBatchState {
  return {
    batch: createEmptyBatch(),
    jurisdiction: null,
    lastBroadcast: 0,
    broadcastCount: 0,
    failedAttempts: 0,
    status: 'empty',
  };
}

/**
 * Check if batch has pending broadcast.
 *
 * Lifecycle model:
 * - `sentBatch` tracks the in-flight on-chain submission.
 * - `batch` remains editable as a draft for next broadcast cycle.
 *
 * We intentionally DO NOT throw when `sentBatch` exists; operators can keep
 * preparing the next batch while waiting for on-chain finalization.
 */
function assertBatchNotPending(jBatchState: JBatchState, operation: string): void {
  if (jBatchState.sentBatch) {
    console.warn(
      `ℹ️ jBatch sentBatch pending (nonce=${jBatchState.sentBatch.entityNonce}) while queueing ${operation} into draft batch`,
    );
  }
}

/**
 * Check whether the batch contains operations.
 */
export function isBatchEmpty(batch: JBatch): boolean {
  return (
    batch.reserveToReserve.length === 0 &&
    batch.reserveToCollateral.length === 0 &&
    batch.collateralToReserve.length === 0 &&
    batch.settlements.length === 0 &&
    batch.disputeStarts.length === 0 &&
    batch.counterDisputes.length === 0 &&
    batch.disputeFinalizations.length === 0 &&
    batch.externalTokenToReserve.length === 0 &&
    batch.reserveToExternalToken.length === 0 &&
    batch.revealSecrets.length === 0 &&
    batch.hashLadderRegistrations.length === 0
  );
}

export function hasJBatchWork(state: JBatchState): boolean {
  return Boolean(state.recoveryBatches?.some(batch => !isBatchEmpty(batch))) || !isBatchEmpty(state.batch);
}

/** When the oldest batch that the chain has not confirmed was first signed. Signing it again does not restart the clock. */
export function chainWaitStartedAt(state: JBatchState): number | null {
  const signed = [...(state.supersededBatches ?? []), ...(state.sentBatch ? [state.sentBatch] : [])];
  return signed.length > 0 ? Math.min(...signed.map(batch => batch.firstSubmittedAt)) : null;
}

/** Change every batch that waits to be signed again; one left empty disappears. */
export function editRecoveryBatches(state: JBatchState | undefined, edit: (batch: JBatch) => number): number {
  if (!state?.recoveryBatches) return 0;
  const removed = state.recoveryBatches.reduce((total, batch) => total + edit(batch), 0);
  const waiting = state.recoveryBatches.filter(batch => !isBatchEmpty(batch));
  if (waiting.length > 0) state.recoveryBatches = waiting;
  else delete state.recoveryBatches;
  return removed;
}

/**
 * Sign it again. Dispute work joins the draft, so the next batch is built from all that waits and from nothing that
 * the chain refuses by then. An exit goes behind the others: its evidence may make it fail every time.
 * Ordinary work stays the batch it was, because it must not overflow the draft.
 */
const requeueBatch = (state: JBatchState, recovered: JBatch): void => {
  const {
    disputeStarts, counterDisputes, disputeFinalizations, revealSecrets, hashLadderRegistrations, ...ordinary
  } = cloneJBatch(recovered);
  const draft = state.batch;
  const dispute = {
    ...createEmptyBatch(), disputeStarts, counterDisputes, disputeFinalizations, revealSecrets, hashLadderRegistrations,
  };
  removeOps([dispute], draft);
  draft.disputeStarts = [...dispute.disputeStarts, ...draft.disputeStarts];
  draft.counterDisputes = [...dispute.counterDisputes, ...draft.counterDisputes];
  draft.disputeFinalizations = [...draft.disputeFinalizations, ...dispute.disputeFinalizations];
  draft.revealSecrets = [...dispute.revealSecrets, ...draft.revealSecrets];
  draft.hashLadderRegistrations = [...dispute.hashLadderRegistrations, ...draft.hashLadderRegistrations];
  const waiting = { ...createEmptyBatch(), ...ordinary };
  if (!isBatchEmpty(waiting)) state.recoveryBatches = [waiting, ...(state.recoveryBatches ?? [])];
};

/** The only exit from sentBatch without a chain confirmation; `requeued` is what must be signed again. */
export function supersedeSentBatch(state: JBatchState, requeued: JBatch): void {
  const sent = state.sentBatch;
  if (!sent) throw new Error('J_BATCH_SUPERSEDE_WITHOUT_SENT_BATCH');
  const known = state.supersededBatches ?? [];
  // The same content signs to the same hash; its first entry keeps the time it was first signed.
  if (sent.entityNonce > (state.entityNonce ?? 0) && !known.some(batch => batch.batchHash === sent.batchHash)) {
    state.supersededBatches = [...known, sent];
  }
  delete state.sentBatch;
  requeueBatch(state, requeued);
  state.status = hasJBatchWork(state) ? 'accumulating' : 'empty';
}

type Deposit = JBatch['reserveToCollateral'][number];
type DepositPair = Deposit['pairs'][number];

/** Keep the pairs that pass. A deposit without any disappears. */
export const filterDeposits = (deposits: Deposit[], keep: (deposit: Deposit, pair: DepositPair) => boolean): Deposit[] =>
  deposits.flatMap(deposit => {
    const pairs = deposit.pairs.filter(pair => keep(deposit, pair));
    return pairs.length > 0 ? [{ ...deposit, pairs }] : [];
  });

/** Remove one copy of every operation of `known` from the batches that wait, first match first. */
const removeOps = (waiting: readonly JBatch[], known: JBatch): void => {
  // Pairs of a signed deposit can have left the queue since, so each pair counts alone.
  const alone = (deposit: Deposit, pair: DepositPair): Deposit => ({ ...deposit, pairs: [pair] });
  for (const family of Object.keys(known) as (keyof JBatch)[]) {
    // The contract encoding decides equality: it leaves out local fields and key order.
    const identity = (op: unknown): string => abiEncodeJBatch({ ...createEmptyBatch(), [family]: [op] });
    const copies = new Map<string, number>();
    const ops = family === 'reserveToCollateral'
      ? known[family].flatMap(deposit => deposit.pairs.map(pair => alone(deposit, pair)))
      : known[family];
    for (const op of ops) copies.set(identity(op), (copies.get(identity(op)) ?? 0) + 1);
    if (copies.size === 0) continue;
    const stays = (op: unknown): boolean => {
      const left = copies.get(identity(op)) ?? 0;
      if (left > 0) copies.set(identity(op), left - 1);
      return left === 0;
    };
    for (const batch of waiting) {
      Object.assign(batch, { [family]: family === 'reserveToCollateral'
        ? filterDeposits(batch[family], (deposit, pair) => stays(alone(deposit, pair)))
        : (batch[family] as unknown[]).filter(stays) });
    }
  }
};

/**
 * The chain mined a replaced batch, so it is the batch in flight after all and its replacement can never run.
 * Its operations leave the queues; without this a transfer would be paid again with the next nonce.
 * An equal one queued after the operator dropped the batch counts as its second attempt: to ask again costs less than
 * to pay twice.
 * A hash we never signed is judged against a batch in flight too, also when ours waits to be signed again.
 */
export function restoreMinedBatch(state: JBatchState, batchHash: string, nonce: number): void {
  const signed = state.supersededBatches?.filter(batch => batch.entityNonce === nonce) ?? [];
  const mined = signed.find(batch => batch.batchHash === batchHash) ?? (state.sentBatch ? undefined : signed.at(-1));
  if (!mined || state.sentBatch?.batchHash === batchHash) return;
  if (state.sentBatch) requeueBatch(state, state.sentBatch.batch);
  removeOps([...(state.recoveryBatches ?? []), state.batch], mined.batch);
  editRecoveryBatches(state, () => 0);
  state.sentBatch = mined;
  state.status = 'sent';
  if (hasJBatchWork(state)) state.autoBroadcastDraft = true;
}

/**
 * Add reserve → collateral operation to batch
 */
export function batchAddReserveToCollateral(
  jBatchState: JBatchState,
  entityId: string,
  counterpartyId: string,
  tokenId: number,
  amount: bigint,
): void {
  if (amount <= 0n) throw new Error('R2C_AMOUNT_MUST_BE_POSITIVE');
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
    throw new Error('R2C_TOKEN_ID_INVALID');
  }
  if (!entityId || !counterpartyId || entityId === counterpartyId) {
    throw new Error('R2C_ACCOUNT_PARTIES_INVALID');
  }
  // Block if batch has pending broadcast
  assertBatchNotPending(jBatchState, 'R2C');

  // Check if we already have an R→C entry for this entity+counterparty+token
  // If yes, aggregate amounts
  const existing = jBatchState.batch.reserveToCollateral.find(
    op => op.receivingEntity === entityId && op.tokenId === tokenId,
  );

  if (existing) {
    // Find the pair entry
    const pair = existing.pairs.find(p => p.entity === counterpartyId);
    if (pair) {
      pair.amount += amount; // Aggregate
    } else {
      const totalPairs = jBatchState.batch.reserveToCollateral.reduce(
        (count, operation) => count + operation.pairs.length,
        0,
      );
      requireArrayRoom(
        'reserveToCollateral.pairs total',
        totalPairs,
        1,
        J_BATCH_CONTRACT_LIMITS.maxReserveToCollateralPairsTotal,
      );
      requireArrayRoom(
        'reserveToCollateral.pairs',
        existing.pairs.length,
        1,
        J_BATCH_CONTRACT_LIMITS.maxReserveToCollateralPairs,
      );
      existing.pairs.push({ entity: counterpartyId, amount });
    }
  } else {
    requireBatchRoom(jBatchState.batch, 'reserveToCollateral');
    const totalPairs = jBatchState.batch.reserveToCollateral.reduce(
      (count, operation) => count + operation.pairs.length,
      0,
    );
    requireArrayRoom(
      'reserveToCollateral.pairs total',
      totalPairs,
      1,
      J_BATCH_CONTRACT_LIMITS.maxReserveToCollateralPairsTotal,
    );
    // Create new entry
    jBatchState.batch.reserveToCollateral.push({
      tokenId,
      receivingEntity: entityId,
      pairs: [{ entity: counterpartyId, amount }],
    });
  }

  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('reserve_to_collateral.added', {
    entity: shortId(entityId),
    counterparty: shortId(counterpartyId),
    tokenId,
    amount: amount.toString(),
  });
}

/**
 * Detect if a settlement is a pure C2R (collateral-to-reserve) operation
 * Pure C2R: one side withdraws `amount` from their share of collateral to their reserve
 *
 * Pattern:
 * - Only 1 diff
 * - No forgiveDebts
 * - One of: leftDiff > 0 XOR rightDiff > 0
 * - collateralDiff = -amount (negative)
 * - ondeltaDiff follows the rule: only left affects ondelta
 *
 * Returns: { isPureC2R: true, withdrawer: 'left'|'right', tokenId, amount } or { isPureC2R: false }
 */
function detectPureC2R(
  diffs: Array<{
    tokenId: number;
    leftDiff: bigint;
    rightDiff: bigint;
    collateralDiff: bigint;
    ondeltaDiff: bigint;
  }>,
  forgiveDebts: Array<{
    leftIsDebtor: boolean;
    tokenId: number;
    debtIndex: number;
    createdSeq: bigint;
  }>,
): { isPureC2R: true; withdrawer: 'left' | 'right'; tokenId: number; amount: bigint } | { isPureC2R: false } {
  // Must have exactly 1 diff
  const [diff] = diffs;
  if (diffs.length !== 1 || !diff) return { isPureC2R: false };

  // Must have no debt forgiveness
  if (forgiveDebts.length > 0) return { isPureC2R: false };

  // collateralDiff must be negative (withdrawing from collateral)
  if (diff.collateralDiff >= 0n) return { isPureC2R: false };

  const amount = -diff.collateralDiff; // Convert to positive

  // Check LEFT withdraws pattern: leftDiff = +amount, rightDiff = 0, ondeltaDiff = -amount
  if (diff.leftDiff === amount && diff.rightDiff === 0n && diff.ondeltaDiff === -amount) {
    return { isPureC2R: true, withdrawer: 'left', tokenId: diff.tokenId, amount };
  }

  // Check RIGHT withdraws pattern: leftDiff = 0, rightDiff = +amount, ondeltaDiff = 0
  if (diff.leftDiff === 0n && diff.rightDiff === amount && diff.ondeltaDiff === 0n) {
    return { isPureC2R: true, withdrawer: 'right', tokenId: diff.tokenId, amount };
  }

  return { isPureC2R: false };
}

const sameHexBytes = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

const sameUnsignedInteger = (left: number | bigint, right: number | bigint): boolean => BigInt(left) === BigInt(right);

/**
 * Signed settlement arrays are hash preimages, so ordering is semantic. An
 * exact transport retry may be ignored, but no field can be merged or replaced
 * after the Hanko has authorized those exact bytes.
 */
const isExactSettlementRetry = (existing: SettlementBatchOp, candidate: SettlementBatchOp): boolean =>
  toEntityId(existing.leftEntity) === toEntityId(candidate.leftEntity) &&
  toEntityId(existing.rightEntity) === toEntityId(candidate.rightEntity) &&
  existing.diffs.length === candidate.diffs.length &&
  existing.diffs.every((diff, index) => {
    const other = candidate.diffs[index];
    return (
      !!other &&
      sameUnsignedInteger(diff.tokenId, other.tokenId) &&
      diff.leftDiff === other.leftDiff &&
      diff.rightDiff === other.rightDiff &&
      diff.collateralDiff === other.collateralDiff &&
      diff.ondeltaDiff === other.ondeltaDiff
    );
  }) &&
  existing.forgiveDebts.length === candidate.forgiveDebts.length &&
  existing.forgiveDebts.every((forgiveness, index) => {
    const other = candidate.forgiveDebts[index];
    return (
      other !== undefined &&
      forgiveness.leftIsDebtor === other.leftIsDebtor &&
      sameUnsignedInteger(forgiveness.tokenId, other.tokenId) &&
      sameUnsignedInteger(forgiveness.debtIndex, other.debtIndex) &&
      forgiveness.createdSeq === other.createdSeq
    );
  }) &&
  sameHexBytes(existing.sig, candidate.sig) &&
  sameUnsignedInteger(existing.nonce, candidate.nonce);

/**
 * Add settlement operation to batch
 * Automatically compresses pure C2R settlements into collateralToReserve for calldata savings
 */
export function batchAddSettlement(
  jBatchState: JBatchState,
  leftEntity: string,
  rightEntity: string,
  diffs: Array<{
    tokenId: number;
    leftDiff: bigint;
    rightDiff: bigint;
    collateralDiff: bigint;
    ondeltaDiff: bigint;
  }>,
  forgiveDebts: Array<{
    leftIsDebtor: boolean;
    tokenId: number;
    debtIndex: number;
    createdSeq: bigint;
  }> = [],
  sig?: string,
  nonce: number = 0,
  initiatorEntity?: string,
  disablePureC2RShortcut: boolean = false,
): void {
  // Block if batch has pending broadcast
  assertBatchNotPending(jBatchState, 'settlement');
  requireArrayRoom('settlement.diffs', 0, diffs.length, J_BATCH_CONTRACT_LIMITS.maxSettlementDiffs);
  requireArrayRoom(
    'settlement.forgiveDebts',
    0,
    forgiveDebts.length,
    J_BATCH_CONTRACT_LIMITS.maxSettlementForgivenessIds,
  );

  // Validate entities are in canonical order
  if (compareEntityIds(toEntityId(leftEntity), toEntityId(rightEntity)) >= 0) {
    throw new Error(`Settlement entities must be ordered: ${leftEntity} >= ${rightEntity}`);
  }

  const hasChanges = diffs.length > 0 || forgiveDebts.length > 0;

  if (hasChanges && (!sig || sig === '0x')) {
    throw new Error(`Settlement ${leftEntity.slice(-4)}↔${rightEntity.slice(-4)} missing hanko signature`);
  }

  const candidate: SettlementBatchOp = {
    leftEntity,
    rightEntity,
    diffs,
    forgiveDebts,
    sig: sig || '',
    nonce,
  };

  // Check the signed full-settlement lane before any shortcut or mutation.
  const existing = jBatchState.batch.settlements.find(
    settlement =>
      toEntityId(settlement.leftEntity) === toEntityId(leftEntity) &&
      toEntityId(settlement.rightEntity) === toEntityId(rightEntity),
  );
  if (existing) {
    if (isExactSettlementRetry(existing, candidate)) return;
    throw new Error(`J_BATCH_SETTLEMENT_CONFLICT:${leftEntity.slice(-4)}:${rightEntity.slice(-4)}`);
  }

  // Compress pure C2R settlements into collateralToReserve (saves calldata)
  const c2rResult = detectPureC2R(diffs, forgiveDebts);
  const shortcutCounterparty = c2rResult.isPureC2R
    ? (c2rResult.withdrawer === 'left' ? rightEntity : leftEntity)
    : undefined;
  const shortcutWithdrawer = c2rResult.isPureC2R
    ? (c2rResult.withdrawer === 'left' ? leftEntity : rightEntity)
    : undefined;
  const shortcutAllowed =
    shortcutCounterparty !== undefined &&
    shortcutWithdrawer !== undefined &&
    Boolean(sig) &&
    !disablePureC2RShortcut &&
    (!initiatorEntity || toEntityId(initiatorEntity) === toEntityId(shortcutWithdrawer));
  const batchOwner = toEntityId(initiatorEntity ?? leftEntity);
  const pairCounterparty = shortcutAllowed
    ? shortcutCounterparty
    : batchOwner === toEntityId(leftEntity)
      ? rightEntity
      : batchOwner === toEntityId(rightEntity)
        ? leftEntity
        : undefined;
  const existingShortcut = pairCounterparty
    ? jBatchState.batch.collateralToReserve.find(
        operation => toEntityId(operation.counterparty) === toEntityId(pairCounterparty),
      )
    : undefined;
  if (existingShortcut) {
    const exactShortcutRetry =
      shortcutAllowed &&
      Boolean(sig) &&
      sameUnsignedInteger(existingShortcut.tokenId, c2rResult.isPureC2R ? c2rResult.tokenId : -1) &&
      c2rResult.isPureC2R &&
      existingShortcut.amount === c2rResult.amount &&
      sameUnsignedInteger(existingShortcut.nonce, nonce) &&
      sig !== undefined &&
      sameHexBytes(existingShortcut.sig, sig);
    if (exactShortcutRetry) return;
    throw new Error(`J_BATCH_SETTLEMENT_CONFLICT:${leftEntity.slice(-4)}:${rightEntity.slice(-4)}`);
  }

  if (shortcutCounterparty !== undefined && shortcutWithdrawer !== undefined && sig && !disablePureC2RShortcut) {
    if (initiatorEntity && toEntityId(initiatorEntity) !== toEntityId(shortcutWithdrawer)) {
      // Initiator isn't the withdrawer; keep full settlement to avoid C2R signature mismatch.
    } else if (c2rResult.isPureC2R) {
      requireBatchRoom(jBatchState.batch, 'collateralToReserve');
      jBatchState.batch.collateralToReserve.push({
        counterparty: shortcutCounterparty,
        tokenId: c2rResult.tokenId,
        amount: c2rResult.amount,
        nonce,
        sig,
      });

      if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
      jBatchLog.debug('collateral_to_reserve.shortcut_added', {
        left: shortId(leftEntity),
        right: shortId(rightEntity),
        withdrawer: c2rResult.withdrawer,
        tokenId: c2rResult.tokenId,
        amount: c2rResult.amount.toString(),
      });
      return; // Skip full settlement
    }
  }

  requireArrayRoom('settlements', jBatchState.batch.settlements.length, 1, J_BATCH_CONTRACT_LIMITS.maxSettlements);
  requireBatchRoom(jBatchState.batch, 'settlement');
  jBatchState.batch.settlements.push(candidate);

  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('settlement.added', {
    left: shortId(leftEntity),
    right: shortId(rightEntity),
    diffs: diffs.length,
  });
}

/** Why no batch can hold this reserve spend; the Rust engine names the same reasons. */
export const reserveSpendIssue = (receivingEntity: string, tokenId: number, amount: bigint): string | null => {
  if (amount <= 0n || amount > UINT256_MAX || tokenId === 0 || !isTokenId(tokenId)) return 'TOKEN_OR_AMOUNT_INVALID';
  return isValidEntityId(receivingEntity) ? null : 'RECEIVING_ENTITY_INVALID';
};

/** The Depository also refuses an R2R to Entity 0, which can never spend what it receives. */
export const reserveToReserveIssue = (receivingEntity: string, tokenId: number, amount: bigint): string | null =>
  reserveSpendIssue(receivingEntity, tokenId, amount) ??
  (BigInt(receivingEntity) === 0n ? 'RECEIVING_ENTITY_ZERO' : null);

/** The Depository pays an R2E to an address: a nonzero id with twelve leading zero bytes. */
export const isExternalRecipient = (receivingEntity: string): boolean =>
  /^0x0{24}[0-9a-f]{40}$/i.test(receivingEntity) && BigInt(receivingEntity) !== 0n;

export const reserveToExternalIssue = (receivingEntity: string, tokenId: number, amount: bigint): string | null =>
  reserveSpendIssue(receivingEntity, tokenId, amount) ??
  (isExternalRecipient(receivingEntity) ? null : 'RECEIVING_ADDRESS_INVALID');

/** Depository `TypeERC721`: one NFT moves as exactly 1, in both directions. */
const ERC721_TOKEN_TYPE = 1;
export const externalTokenToReserveIssue = (tokenType: number, amount: bigint, externalTokenId: bigint): string | null => {
  if (!Number.isInteger(tokenType) || tokenType < 0 || tokenType > 255 || externalTokenId < 0n || externalTokenId > UINT256_MAX) {
    return `E2R_TOKEN_INVALID:${tokenType}:${externalTokenId}`;
  }
  if (amount <= 0n || amount > UINT256_MAX) return 'AMOUNT_INVALID';
  return tokenType === ERC721_TOKEN_TYPE && amount !== 1n ? 'ERC721_AMOUNT_NOT_ONE' : null;
};

/**
 * Add reserve → reserve transfer to batch
 */
export function batchAddReserveToReserve(
  jBatchState: JBatchState,
  receivingEntity: string,
  tokenId: number,
  amount: bigint,
): void {
  const issue = reserveToReserveIssue(receivingEntity, tokenId, amount);
  if (issue) throw new Error(`R2R_${issue}`);
  assertBatchNotPending(jBatchState, 'R2R');
  requireBatchRoom(jBatchState.batch, 'reserveToReserve');

  jBatchState.batch.reserveToReserve.push({
    receivingEntity,
    tokenId,
    amount,
  });

  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('reserve_to_reserve.added', {
    receivingEntity: shortId(receivingEntity),
    tokenId,
    amount: amount.toString(),
  });
}

/**
 * Add external token → reserve deposit to batch.
 * Execution still happens on Depository.processBatch, but submission must come from the external EOA.
 */
export function batchAddExternalTokenToReserve(
  jBatchState: JBatchState,
  entityId: string,
  contractAddress: string,
  amount: bigint,
  tokenType: number = 0,
  externalTokenId: bigint = 0n,
  internalTokenId: number = 0,
): void {
  const issue = externalTokenToReserveIssue(tokenType, amount, externalTokenId);
  if (issue) throw new Error(`E2R_${issue}`);
  assertBatchNotPending(jBatchState, 'E2R');
  requireBatchRoom(jBatchState.batch, 'externalTokenToReserve');

  jBatchState.batch.externalTokenToReserve.push({
    entity: entityId,
    contractAddress,
    externalTokenId,
    tokenType,
    internalTokenId,
    amount,
  });

  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('external_to_reserve.added', {
    entity: shortId(entityId),
    contract: shortHash(contractAddress),
    amount: amount.toString(),
    internalTokenId,
  });
}

/**
 * Add reserve → external withdrawal to batch.
 * receivingEntity must already be the bytes32-encoded destination address.
 */
export function batchAddReserveToExternal(
  jBatchState: JBatchState,
  receivingEntity: string,
  tokenId: number,
  amount: bigint,
): void {
  const issue = reserveToExternalIssue(receivingEntity, tokenId, amount);
  if (issue) throw new Error(`R2E_${issue}`);
  assertBatchNotPending(jBatchState, 'R2E');
  requireBatchRoom(jBatchState.batch, 'reserveToExternalToken');

  jBatchState.batch.reserveToExternalToken.push({
    receivingEntity,
    tokenId,
    amount,
  });

  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('reserve_to_external.added', {
    receivingEntity: shortId(receivingEntity),
    tokenId,
    amount: amount.toString(),
  });
}

/**
 * Add HTLC secret reveal to batch (idempotent per transformer+secret)
 */
/** A reveal waits once, and in the draft: an aborted batch may keep reverting for another operation's sake. */
export function batchAddRevealSecret(jBatchState: JBatchState, transformer: string, secret: string): void {
  // Block if batch has pending broadcast
  assertBatchNotPending(jBatchState, 'secret reveal');
  const exists = jBatchState.batch.revealSecrets.find(r => r.transformer === transformer && r.secret === secret);
  if (exists) {
    return;
  }
  jBatchState.batch.revealSecrets.push({ transformer, secret });
  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('secret_reveal.added', {
    secret: shortHash(secret),
    transformer: shortHash(transformer),
  });
}

/**
 * Queue a cross-j hash-ladder reveal registration (idempotent per ladder+ratio).
 *
 * The contract verifies the material against the ladder commitment and records
 * the ratio under the signing entity's key. Registration is the ONLY on-chain
 * settlement evidence a pull ever reads; dispute calldata carries no pull
 * binaries anymore.
 */
export function batchAddHashLadderRegistration(
  jBatchState: JBatchState,
  registration: {
    counterpartyEntity: string;
    targetRole: boolean;
    fullHash: string;
    partialRoot: string;
    witness: {
      fillRatio: number;
      fullSecret: string;
      reveals: [string, string, string, string];
    };
  },
): void {
  assertBatchNotPending(jBatchState, 'hash-ladder reveal');
  const ladderHash = hashLadderRegistrationKey(registration);
  const changed = upsertHashLadderRegistration(jBatchState.batch.hashLadderRegistrations, registration, () => {
    requireArrayRoom(
      'hashLadderRegistrations',
      jBatchState.batch.hashLadderRegistrations.length,
      1,
      J_BATCH_CONTRACT_LIMITS.maxHashLadderRegistrations,
    );
  });
  if (!changed) return;
  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('hash_ladder_reveal.added', {
    counterpartyEntity: shortHash(registration.counterpartyEntity),
    ladderHash: shortHash(ladderHash),
    fillRatio: registration.witness.fillRatio,
    targetRole: registration.targetRole,
  });
}

const hashLadderRegistrationKey = (
  registration: Pick<HashLadderRegistration, 'counterpartyEntity' | 'fullHash' | 'partialRoot'>,
): string =>
  ethers
    .keccak256(
      ethers.solidityPacked(
        ['bytes32', 'bytes32', 'bytes32'],
        [registration.counterpartyEntity, registration.fullHash, registration.partialRoot],
      ),
    )
    .toLowerCase();

/**
 * Whether one Account-scoped registration can enter this mutable draft.
 * Replacing an existing Target slot consumes no new contract array capacity.
 */
export const hasHashLadderRegistrationRoom = (batch: JBatch, registration: HashLadderRegistration): boolean => {
  const slotExists = batch.hashLadderRegistrations.some(
    existing =>
      existing.targetRole === registration.targetRole &&
      hashLadderRegistrationKey(existing) === hashLadderRegistrationKey(registration),
  );
  if (slotExists) return true;
  return batch.hashLadderRegistrations.length < J_BATCH_CONTRACT_LIMITS.maxHashLadderRegistrations;
};

/** One canonical dedupe/replacement policy for normal queueing and recovery merges. */
function upsertHashLadderRegistration(
  registrations: HashLadderRegistration[],
  registration: HashLadderRegistration,
  beforeAppend: () => void = () => undefined,
): boolean {
  const ladderHash = hashLadderRegistrationKey(registration);
  const normalized = {
    counterpartyEntity: registration.counterpartyEntity.toLowerCase(),
    targetRole: registration.targetRole,
    fullHash: registration.fullHash,
    partialRoot: registration.partialRoot,
    witness: {
      fillRatio: registration.witness.fillRatio,
      fullSecret: registration.witness.fullSecret,
      reveals: [...registration.witness.reveals] as [string, string, string, string],
    },
  };
  const existingIndex = registrations.findIndex(
    existing =>
      existing.targetRole === registration.targetRole &&
      existing.counterpartyEntity.toLowerCase() === registration.counterpartyEntity.toLowerCase() &&
      hashLadderRegistrationKey(existing) === ladderHash,
  );
  const existing = existingIndex >= 0 ? registrations[existingIndex] : undefined;
  if (existing) {
    const existingRatio = existing.witness.fillRatio;
    if (existingRatio === registration.witness.fillRatio) return false;
    if (!registration.targetRole || registration.witness.fillRatio < existingRatio) {
      throw new Error(
        `J_HASH_LADDER_REGISTRATION_CONFLICT:${ladderHash}:` +
          `${registration.targetRole ? 'target' : 'source'}:` +
          `${existingRatio}:${registration.witness.fillRatio}`,
      );
    }
    registrations[existingIndex] = normalized;
  } else {
    beforeAppend();
    registrations.push(normalized);
  }
  return true;
}

/** Lock the highest mutually signed counter-proof before the Account deadline. */
export function batchAddCounterDispute(
  jBatchState: JBatchState,
  counterProof: JBatch['counterDisputes'][number],
): void {
  assertBatchNotPending(jBatchState, 'counter-dispute');
  const counterparty = counterProof.counterentity.toLowerCase();
  const initialHash = counterProof.initialProofbodyHash.toLowerCase();
  const bodyHash = ethers
    .keccak256(ethers.AbiCoder.defaultAbiCoder().encode([PROOF_BODY_PARAM], [counterProof.counterProofbody]))
    .toLowerCase();
  const existingIndex = jBatchState.batch.counterDisputes.findIndex(
    item => item.counterentity.toLowerCase() === counterparty,
  );
  const existing = existingIndex >= 0 ? jBatchState.batch.counterDisputes[existingIndex] : undefined;
  if (existing) {
    const existingBodyHash = ethers
      .keccak256(ethers.AbiCoder.defaultAbiCoder().encode([PROOF_BODY_PARAM], [existing.counterProofbody]))
      .toLowerCase();
    if (
      existing.initialNonce !== counterProof.initialNonce ||
      existing.initialProofbodyHash.toLowerCase() !== initialHash
    ) {
      throw new Error(`J_COUNTER_DISPUTE_INITIAL_BINDING_CONFLICT:${counterparty}`);
    }
    if (counterProof.counterNonce < existing.counterNonce) {
      throw new Error(`J_COUNTER_DISPUTE_NONCE_REGRESSION:${counterparty}`);
    }
    if (counterProof.counterNonce === existing.counterNonce) {
      if (counterProof.proposerIsLeft !== existing.proposerIsLeft) {
        if (!counterProof.proposerIsLeft) {
          throw new Error(`J_COUNTER_DISPUTE_ROLE_REGRESSION:${counterparty}`);
        }
      } else if (bodyHash !== existingBodyHash) {
        throw new Error(`J_COUNTER_DISPUTE_HASH_CONFLICT:${counterparty}:${counterProof.counterNonce}`);
      } else {
        return;
      }
    }
    jBatchState.batch.counterDisputes[existingIndex] = structuredClone(counterProof);
  } else {
    jBatchState.batch.counterDisputes.push(structuredClone(counterProof));
  }
  if (jBatchState.status === 'empty') jBatchState.status = 'accumulating';
  jBatchLog.debug('counter_dispute.added', {
    counterparty: shortHash(counterparty),
    counterNonce: counterProof.counterNonce,
    bodyHash: shortHash(bodyHash),
  });
}
