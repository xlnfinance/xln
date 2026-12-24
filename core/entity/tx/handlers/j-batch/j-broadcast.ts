/**
 * J-Broadcast Handler
 *
 * Entity broadcasts accumulated jBatch via entity consensus (hashesToSign pipeline).
 *
 * Flow:
 * 1. Validate batch is non-empty, jurisdiction configured
 * 2. Encode batch + compute batchHash (deterministic: uses tracked entity nonce)
 * 3. Create JTx WITHOUT hanko (will be attached post-commit by entity-consensus)
 * 4. Return hashesToSign with batchHash (type: 'jBatch')
 * 5. Entity consensus signs batchHash (single-signer shortcut or full multisig)
 * 6. Post-commit: entity-consensus attaches quorum hanko to JTx
 * 7. Runtime submits JTx via JAdapter
 */

import type { EntityState, EntityInput, HashType } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { JInput } from '../../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../../types/entity-tx';
import type { JTx } from '../../../../types/jurisdiction-runtime';
import { requireUsableContractAddress } from '../../../../jurisdiction/machine/contract-address';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import {
  J_BATCH_CONTRACT_LIMITS,
  isBatchEmpty, batchOpCount, cloneJBatch, encodeJBatch, encodedJBatchBytes,
  computeBatchHankoHash, createEmptyBatch,
  hasAutomaticWork,
  hasJBatchWork,
  assertJBatchWithinContractLimits,
  type JBatch,
  type JBatchState,
} from '../../../../jurisdiction/machine/batch';
import { validateBatchFeeOverrides } from '../../../../jurisdiction/machine/batch-validation';
import { dropRefusedOps, hasRefusedSentBatchOps } from '../../dispute-finalize-guards';
import {
  getJurisdictionConfigName,
  requireRuntimeJurisdictionConfigByName,
} from '../../../../jurisdiction/machine/jurisdiction-runtime';
import type { EntityTxReducerResult } from '../../apply';
import { createStructuredLogger, shortHash, shortId } from '../../../../support/logger';
import { getEntityLeaderState } from '../../../consensus/leader';
import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { requireBoundaryUint } from '../../../../protocol/boundary-validation';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

const resolveBroadcastJurisdiction = (
  state: EntityState,
  env: EntityRuntimeContext,
): ReturnType<typeof requireRuntimeJurisdictionConfigByName> | null => {
  const configuredName = getJurisdictionConfigName(state.config.jurisdiction);
  if (!configuredName) {
    addMessage(state, '❌ No jurisdiction configured for this entity');
    return null;
  }
  try {
    return requireRuntimeJurisdictionConfigByName(env, configuredName, state.config.jurisdiction);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addMessage(state, `❌ Jurisdiction unavailable: ${message}`);
    return null;
  }
};

type PreparedBroadcast = {
  batchHash: string;
  batchGeneration: number;
  encodedBatch: string;
  jTx: JTx;
  nextNonce: bigint;
  opCount: number;
};

/** In the order in which the contract carries them out. */
const ORDINARY_FAMILIES = [
  'externalTokenToReserve', 'reserveToReserve', 'collateralToReserve', 'settlements', 'reserveToCollateral',
  'reserveToExternalToken',
] as const satisfies readonly (keyof JBatch)[];

/** Move every op of one family after the first `keep` to the front of `to`. */
const moveOps = <F extends keyof JBatch>(from: JBatch, to: JBatch, family: F, keep: number): void => {
  const moved = (from[family] as JBatch[F][number][]).splice(keep);
  to[family] = [...moved, ...to[family]] as JBatch[F];
};

/**
 * Peers decide how many disputes run at once and how large their proofs are, so
 * the draft is a queue that can exceed one contract batch. The newest ops wait
 * for the next batch; a throw here or at queueing time would halt the Hub on
 * demand.
 */
const cutToContractLimits = (selected: JBatch, remainder: JBatch): void => {
  const limits = J_BATCH_CONTRACT_LIMITS;
  moveOps(selected, remainder, 'disputeStarts', limits.maxDisputeStarts);
  moveOps(selected, remainder, 'counterDisputes', limits.maxCounterDisputes);
  moveOps(selected, remainder, 'hashLadderRegistrations', limits.maxHashLadderRegistrations);
  const otherOps = batchOpCount(selected) - selected.revealSecrets.length;
  moveOps(selected, remainder, 'revealSecrets', Math.min(limits.maxSecretReveals, limits.maxTotalOps - otherOps));
  for (const family of ['disputeFinalizations', 'disputeStarts', 'counterDisputes'] as const) {
    while (selected[family].length > 0 && batchOpCount(selected) > 1
      && encodedJBatchBytes(selected) > limits.maxEncodedBatchBytes) {
      moveOps(selected, remainder, family, selected[family].length - 1);
    }
  }
};

/**
 * Moves that came back to a full draft can exceed one contract batch. After the first one that does not fit all others
 * wait too, so that money comes in before it is spent.
 */
const cutOrdinaryToContractLimits = (selected: JBatch, remainder: JBatch): void => {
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

type NextBroadcast = {
  batchClass: 'deadline' | 'dispute' | 'ordinary';
  selected: JBatch;
  draft: JBatch;
  recoveryBatches: JBatch[];
};

/**
 * One processBatch is atomic, so an operation that can revert delays everything beside it until the batch is
 * withdrawn. `deadline`: answers, reveals and registrations, which no peer can make revert before their deadline.
 * `dispute`: starts and one exit, which revert when the peer opened or closed the dispute first. `ordinary`: the rest,
 * down to a withdrawal that the token itself refuses. They never share a batch. Deadline work always leaves first, and
 * the other two take turns, so neither can hold the other for ever.
 *
 * An `automatic` send is one that nobody signed. It takes only dispute work and ordinary batches that were signed before,
 * so an unsigned move in the draft neither leaves nor holds a dispute step.
 */
export const nextBroadcast = (
  jBatchState: Pick<JBatchState, 'batch' | 'recoveryBatches' | 'ordinaryNext'>,
  nowSec: number,
  automatic: boolean,
): NextBroadcast | undefined => {
  const draft = cloneJBatch(jBatchState.batch);
  const recoveryBatches = [...(jBatchState.recoveryBatches ?? [])];
  if (!automatic) {
    // The signature covers the ordinary operations of this moment. One that is added later stays unsigned in the draft.
    const signed = createEmptyBatch();
    for (const family of ORDINARY_FAMILIES) moveOps(draft, signed, family, 0);
    if (!isBatchEmpty(signed)) recoveryBatches.push(signed);
  }
  const selected = createEmptyBatch();
  const take = (batchClass: NextBroadcast['batchClass']): JBatch => {
    if (batchClass === 'deadline') {
      for (const family of ['counterDisputes', 'hashLadderRegistrations', 'revealSecrets'] as const) {
        moveOps(draft, selected, family, 0);
      }
    } else if (batchClass === 'dispute') {
      moveOps(draft, selected, 'disputeStarts', 0);
      // A finalization executes adversarial transformer evidence and can use about 8M gas, so each batch takes the
      // first one that is due. One that is not due stays behind: in flight before T it would block every reveal.
      const due = draft.disputeFinalizations.findIndex(
        proof => proof.submitNotBeforeTimestamp === undefined || proof.submitNotBeforeTimestamp <= nowSec,
      );
      if (due >= 0) selected.disputeFinalizations = draft.disputeFinalizations.splice(due, 1);
    } else {
      const signed = recoveryBatches.shift();
      if (!signed) return selected;
      const first = cloneJBatch(signed);
      const rest = createEmptyBatch();
      cutOrdinaryToContractLimits(first, rest);
      if (!isBatchEmpty(rest)) recoveryBatches.unshift(rest);
      return first;
    }
    cutToContractLimits(selected, draft);
    return selected;
  };
  const turns = jBatchState.ordinaryNext ? ['ordinary', 'dispute'] as const : ['dispute', 'ordinary'] as const;
  for (const batchClass of ['deadline', ...turns] as const) {
    const batch = take(batchClass);
    if (!isBatchEmpty(batch)) return { batchClass, selected: batch, draft, recoveryBatches };
  }
  return undefined;
};

const prepareBroadcast = (
  jBatchState: NonNullable<EntityState['jBatchState']>,
  timestamp: number,
  batch: JBatch,
  entityTx: Extract<EntityTx, { type: 'j_broadcast' }>,
  entityId: string,
  jurisdiction: ReturnType<typeof requireRuntimeJurisdictionConfigByName>,
  signerId: string,
): PreparedBroadcast => {
  const depositoryAddress = requireUsableContractAddress('depository', jurisdiction.depositoryAddress);
  requireUsableContractAddress('entity_registry', jurisdiction.entityRegistryAddress);
  const chainId = BigInt(jurisdiction.chainId ?? 0);
  const nextNonce = BigInt(jBatchState.entityNonce ?? 0) + 1n;
  assertJBatchWithinContractLimits(batch, 'j_broadcast');
  const encodedBatch = encodeJBatch(batch);
  const batchHash = computeBatchHankoHash(chainId, depositoryAddress, entityId, encodedBatch, nextNonce);
  const batchSize = batchOpCount(batch);
  const opCount = batchSize;
  const batchGeneration = jBatchState.broadcastCount + 1;
  const jTx: JTx = {
    type: 'batch',
    entityId,
    data: {
      batch: cloneJBatch(batch),
      batchHash,
      encodedBatch,
      entityNonce: requireBoundaryUint(nextNonce, 'J_BROADCAST_ENTITY_NONCE_INVALID'),
      batchGeneration,
      ...(entityTx.data?.feeOverrides ? { feeOverrides: { ...entityTx.data.feeOverrides } } : {}),
      batchSize,
      signerId,
    },
    timestamp,
  };
  jBatchActionLog.debug('broadcast.submit', {
    entity: shortId(entityId),
    jurisdiction: jurisdiction.name,
    batchSize,
    opCount,
    nonce: nextNonce.toString(),
    batchHash: shortHash(batchHash),
  });
  return { batchHash, batchGeneration, encodedBatch, jTx, nextNonce, opCount };
};

const commitBroadcast = (
  jBatchState: NonNullable<EntityState['jBatchState']>,
  timestamp: number,
  entityTx: Extract<EntityTx, { type: 'j_broadcast' }>,
  prepared: PreparedBroadcast,
  { batchClass, selected, draft, recoveryBatches }: NextBroadcast,
): void => {
  jBatchState.sentBatch = {
    batch: cloneJBatch(selected),
    batchHash: prepared.batchHash,
    encodedBatch: prepared.encodedBatch,
    entityNonce: requireBoundaryUint(
      prepared.nextNonce,
      'J_BROADCAST_ENTITY_NONCE_INVALID',
    ),
    firstSubmittedAt: timestamp,
    lastSubmittedAt: 0,
    submitAttempts: 0,
    ...(entityTx.data?.feeOverrides ? { feeOverrides: { ...entityTx.data.feeOverrides } } : {}),
  };
  jBatchState.batch = draft;
  if (recoveryBatches.length === 0) delete jBatchState.recoveryBatches;
  else jBatchState.recoveryBatches = recoveryBatches;
  if (batchClass === 'dispute') jBatchState.ordinaryNext = true;
  else if (batchClass === 'ordinary') delete jBatchState.ordinaryNext;
  // What stayed behind and needs no signature goes out when this batch ends, whatever class it has.
  if (hasAutomaticWork(jBatchState)) {
    jBatchState.autoBroadcastDraft = true;
  } else {
    delete jBatchState.autoBroadcastDraft;
  }
  jBatchState.broadcastCount = prepared.batchGeneration;
  jBatchState.lastBroadcast = timestamp;
  jBatchState.status = 'sent';
};

export async function handleJBroadcast(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'j_broadcast' }>,
  env: EntityRuntimeContext,
  mutableFrameState = false,
): Promise<EntityTxReducerResult> {
  const { feeOverrides } = entityTx.data;
  const automatic = entityTx.data.automatic === true;
  if (feeOverrides !== undefined) validateBatchFeeOverrides(feeOverrides, 'J_BROADCAST_FEES');
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const jOutputs: JInput[] = [];

  // A sentBatch holding an expired counter-dispute or disputed/stale settlement
  // would revert on every retry; defer superseding it until after we scrub the
  // existing draft/recovery batches so refused draft ops are not promoted.
  // Healthy in-flight batches still reject untouched before mutating the draft.
  const jBatchState = newState.jBatchState;
  const sent = jBatchState?.sentBatch;
  if (automatic && jBatchState?.sentBatch) {
    // Nobody waits for an answer to this request, and the end of the batch in flight sends the same work.
    if (hasAutomaticWork(jBatchState)) jBatchState.autoBroadcastDraft = true;
    if (!hasRefusedSentBatchOps(newState, jBatchState)) return { newState, outputs, jOutputs };
  }
  if (sent && !hasRefusedSentBatchOps(newState, jBatchState)) {
    throw rejectFailure('SENT_BATCH_PENDING',
      `SENT_BATCH_PENDING:nonce=${sent.entityNonce}:attempts=${sent.submitAttempts}`);
  }

  // An Entity's own wake can broadcast before it ever had a draft: no draft is an empty draft.
  // dropRefusedOps scrubs draft + recoveryBatches (requireObservedOnChain = false) first,
  // then calls scrubRefusedSentBatch (requireObservedOnChain = true).
  if (jBatchState) dropRefusedOps(env, newState, jBatchState);
  const remainingSent = newState.jBatchState?.sentBatch;
  if (remainingSent) {
    throw rejectFailure('SENT_BATCH_PENDING',
      `SENT_BATCH_PENDING:nonce=${remainingSent.entityNonce}:attempts=${remainingSent.submitAttempts}`);
  }
  if (!jBatchState || !hasJBatchWork(jBatchState)) {
    const msg = 'ℹ️ j_broadcast skipped: jBatch is empty';
    addMessage(newState, msg);
    return { newState, outputs, jOutputs };
  }

  const jurisdiction = resolveBroadcastJurisdiction(newState, env);
  if (!jurisdiction) return { newState, outputs, jOutputs };
  newState.config = {
    ...newState.config,
    jurisdiction,
  };
  if (!BigInt(jurisdiction.chainId ?? 0)) {
    addMessage(newState, '❌ Missing chainId');
    return { newState, outputs, jOutputs };
  }

  // ── Validate: signerId available ──
  const signerId = getEntityLeaderState(entityState).activeValidatorId;
  if (!signerId) {
    addMessage(newState, '❌ No signerId available');
    return { newState, outputs, jOutputs };
  }

  const next = nextBroadcast(jBatchState, Math.floor(newState.timestamp / 1000), automatic);
  if (!next) return { newState, outputs, jOutputs };
  const { selected, batchClass } = next;
  const prepared = prepareBroadcast(
    jBatchState,
    newState.timestamp,
    selected,
    entityTx,
    entityState.entityId,
    jurisdiction,
    signerId,
  );
  jOutputs.push({ jurisdictionName: jurisdiction.name, jTxs: [prepared.jTx] });
  commitBroadcast(jBatchState, newState.timestamp, entityTx, prepared, next);
  // IMPORTANT: do not advance entityNonce optimistically here.
  // If network submission fails, optimistic increment causes permanent nonce desync.
  // entityNonce is advanced only when HankoBatchProcessed is observed.

  addMessage(newState, `📤 Batch (${prepared.opCount} ops) → hashesToSign [nonce=${prepared.nextNonce}]`);
  if (batchClass !== 'ordinary') {
    addMessage(newState, '⚖️ Dispute operations broadcast before ordinary queued operations');
  }

  // ── Return hashesToSign for entity consensus ──
  const hashesToSign: Array<{ hash: string; type: HashType; context: string }> = [{
    hash: prepared.batchHash,
    type: 'jBatch',
    context: `jBatch:${entityState.entityId.slice(-4)}:nonce:${prepared.nextNonce}`,
  }];

  return { newState, outputs, jOutputs, hashesToSign };
}
