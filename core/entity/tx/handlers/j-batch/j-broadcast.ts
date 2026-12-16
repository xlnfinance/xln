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

import type { BookIntentSlotWriter } from '../../../books/book-intents';
import { refreshDisputeSecretArguments } from '../../../dispute-secret-arguments';
import { requireAccountClauseEvaluatorAddress } from '../../../../account/consensus/helpers';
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
  computeBatchHankoHash, createEmptyBatch, editRecoveryBatches,
  hasJBatchWork,
  assertJBatchWithinContractLimits,
  type JBatch,
} from '../../../../jurisdiction/machine/batch';
import { flushDeferredHashLadderReveals } from '../../j-events-htlc';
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


const hasTimeCriticalJBatchOps = (batch: JBatch): boolean =>
  batch.disputeStarts.length > 0
  || batch.counterDisputes.length > 0
  || batch.disputeFinalizations.length > 0
  || batch.revealSecrets.length > 0
  || batch.hashLadderRegistrations.length > 0;

type DisputeFamily = 'disputeStarts' | 'counterDisputes' | 'disputeFinalizations' | 'hashLadderRegistrations' | 'revealSecrets';

/** Move every op of one family after the first `keep` to the front of `to`. */
const moveOps = <F extends DisputeFamily>(from: JBatch, to: JBatch, family: F, keep: number): void => {
  const moved = from[family].splice(keep) as JBatch[F][number][];
  to[family] = [...moved, ...to[family]] as JBatch[F];
};

/**
 * Peers decide how many disputes run at once and how large their proofs are, so
 * the draft is a queue that can exceed one contract batch. The newest ops wait
 * for the next batch; a throw here or at queueing time would halt the Hub on
 * demand. Reveals yield to the registrations that must travel with their start.
 */
const cutToContractLimits = (selected: JBatch, remainder: JBatch): void => {
  const limits = J_BATCH_CONTRACT_LIMITS;
  moveOps(selected, remainder, 'disputeStarts', limits.maxDisputeStarts);
  moveOps(selected, remainder, 'counterDisputes', limits.maxCounterDisputes);
  const otherOps = batchOpCount(selected) - selected.revealSecrets.length;
  moveOps(selected, remainder, 'revealSecrets', Math.min(limits.maxSecretReveals, limits.maxTotalOps - otherOps));
  // The chain judges a finalization's payments by the secrets revealed so far.
  if (remainder.revealSecrets.length > 0) moveOps(selected, remainder, 'disputeFinalizations', 0);
  for (const family of ['disputeFinalizations', 'disputeStarts', 'counterDisputes'] as const) {
    while (selected[family].length > 0 && batchOpCount(selected) > 1
      && encodedJBatchBytes(selected) > limits.maxEncodedBatchBytes) {
      moveOps(selected, remainder, family, selected[family].length - 1);
    }
  }
};

/**
 * One processBatch is atomic. A reverting ERC-20 withdrawal
 * (`reserveToExternalToken` → Depository E3/E11) must never share the
 * transaction with a counter-dispute, reveal, hash-ladder registration or
 * finalization. Time-critical ops take this broadcast; withdrawals wait.
 */
export const takeBroadcastBatch = (current: JBatch, nowSec: number): {
  selected: JBatch;
  remainder: JBatch;
  disputePriority: boolean;
} => {
  const selected = cloneJBatch(current);
  // Queued exits must not occupy sentBatch before T and block new reveal work.
  selected.disputeFinalizations = selected.disputeFinalizations.filter(
    proof => proof.submitNotBeforeTimestamp === undefined || proof.submitNotBeforeTimestamp <= nowSec,
  );
  const disputePriority = hasTimeCriticalJBatchOps(selected);
  if (!disputePriority) {
    const remainder = createEmptyBatch();
    remainder.disputeFinalizations = cloneJBatch(current).disputeFinalizations.filter(
      proof => proof.submitNotBeforeTimestamp !== undefined && proof.submitNotBeforeTimestamp > nowSec,
    );
    return { selected, remainder, disputePriority: false };
  }
  const remainder = cloneJBatch(current);
  const priority = createEmptyBatch();
  for (const family of ['disputeStarts', 'counterDisputes', 'hashLadderRegistrations', 'revealSecrets'] as const) {
    moveOps(selected, priority, family, 0);
    remainder[family] = [];
  }
  // Registry writes are independent public evidence, but an accepted reveal
  // must still be mined before a queued finalization: the transformer in that
  // finalization reads the registry synchronously. Starts may share the batch;
  // Depository processes starts, then registrations, then finalizations.
  if (priority.hashLadderRegistrations.length === 0) {
    // A finalization executes adversarial transformer evidence and can consume
    // roughly 8M gas. FIFO one-at-a-time keeps every broadcast valid; finality
    // below automatically releases the next parked operation.
    priority.disputeFinalizations = selected.disputeFinalizations.slice(0, 1);
    const readyIndex = current.disputeFinalizations.findIndex(
      proof => proof.submitNotBeforeTimestamp === undefined || proof.submitNotBeforeTimestamp <= nowSec,
    );
    remainder.disputeFinalizations = remainder.disputeFinalizations.filter((_, index) => index !== readyIndex);
  }
  cutToContractLimits(priority, remainder);
  return { selected: priority, remainder, disputePriority: true };
};

/**
 * The next batch to send. An aborted batch goes before the draft, unless the draft holds time-critical ops:
 * an exit that is not due yet, or a batch that keeps reverting, must never hold back a reveal or a dispute.
 */
const nextBroadcast = (jBatchState: NonNullable<EntityState['jBatchState']>, nowSec: number) => {
  const recovered = (jBatchState.recoveryBatches ?? []).map((batch, recoveryIndex) => ({
    recoveryIndex, ...takeBroadcastBatch(batch, nowSec),
  }));
  const draft = { recoveryIndex: undefined, ...takeBroadcastBatch(jBatchState.batch, nowSec) };
  const ordered = draft.disputePriority ? [draft, ...recovered] : [...recovered, draft];
  return ordered.find(candidate => !isBatchEmpty(candidate.selected));
};

/** From T a counter-proof can only revert, and first in line it would hold back every other operation. */
const dropExpiredCounterDisputes = (state: EntityState, jBatchState: NonNullable<EntityState['jBatchState']>): void => {
  const drop = (batch: JBatch): number => {
    const queued = batch.counterDisputes;
    batch.counterDisputes = queued.filter(({ counterentity }) => {
      const timeout = state.accounts.get(String(counterentity))?.activeDispute?.disputeTimeout;
      return timeout !== undefined && state.timestamp < Number(timeout) * 1000;
    });
    return queued.length - batch.counterDisputes.length;
  };
  const dropped = drop(jBatchState.batch) + editRecoveryBatches(jBatchState, drop);
  if (dropped > 0) addMessage(state, `❌ ${dropped} counter-proof(s) missed the dispute timeout`);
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
  selected: JBatch,
  remainder: JBatch,
  recoveryIndex: number | undefined,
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
  if (recoveryIndex !== undefined) {
    const queue = jBatchState.recoveryBatches ?? [];
    queue.splice(recoveryIndex, 1, ...(isBatchEmpty(remainder) ? [] : [remainder]));
    if (queue.length === 0) delete jBatchState.recoveryBatches;
    else jBatchState.recoveryBatches = queue;
  } else {
    jBatchState.batch = remainder;
  }
  // Registration-priority submission may park any unrelated operation, not
  // only a finalization. The exact ACK must therefore continue whenever the
  // selected batch left a non-empty remainder; keying this latch to one op
  // class strands valid R2R/R2C/settlement work indefinitely.
  if (hasJBatchWork(jBatchState)) {
    jBatchState.autoBroadcastDraft = true;
  } else {
    delete jBatchState.autoBroadcastDraft;
  }
  jBatchState.broadcastCount = prepared.batchGeneration;
  jBatchState.lastBroadcast = timestamp;
  jBatchState.status = 'sent';
};

const refreshBroadcastDisputeArguments = (
  selected: JBatch,
  state: EntityState,
  env: EntityRuntimeContext,
  bookIntentSlot: BookIntentSlotWriter | undefined,
): void => {
  // Refresh only the mutable selected draft, including recovery drafts. Sent
  // bytes and starter commitments remain immutable under their original Hanko.
  // A preimage learned earlier in this Entity frame is still a Book intent. This
  // batch is the last one that can carry it.
  const readEntry = (hashlock: string) => bookIntentSlot
    ? bookIntentSlot.getPaybookEntry(state, hashlock)
    : state.paybook.entries.get(hashlock);
  for (const proof of selected.disputeFinalizations) {
    if (proof.finalProofbody.transformers.length === 0 || proof.cooperative
      || (state.entityId < String(proof.counterentity)) === proof.startedByLeft) continue;
    const account = state.accounts.get(String(proof.counterentity));
    if (!account) throw new Error(`DISPUTE_ARGUMENT_ACCOUNT_MISSING:${proof.counterentity}`);
    proof.otherArguments = refreshDisputeSecretArguments(
      proof.finalProofbody, proof.otherArguments, readEntry, String(proof.counterentity),
      requireAccountClauseEvaluatorAddress(env.state, account.state),
    );
  }
};

export async function handleJBroadcast(
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'j_broadcast' }>,
  env: EntityRuntimeContext,
  mutableFrameState = false,
  bookIntentSlot?: BookIntentSlotWriter,
): Promise<EntityTxReducerResult> {
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const jOutputs: JInput[] = [];

  // A user retry may race a real receipt. Reject before mutating the draft;
  // the immutable sent batch and the remaining user queue must survive.
  const sent = newState.jBatchState?.sentBatch;
  if (sent) {
    throw rejectFailure('SENT_BATCH_PENDING',
      `SENT_BATCH_PENDING:nonce=${sent.entityNonce}:attempts=${sent.submitAttempts}`);
  }

  // Porter reveals deferred while finalize occupied the entity batch.
  const flushed = flushDeferredHashLadderReveals(newState);
  if (flushed > 0) {
    addMessage(newState, `🌉 Flushed ${flushed} deferred hash-ladder reveal(s) into jBatch`);
  }

  // An Entity's own wake can broadcast before it ever had a draft: no draft is an empty draft.
  const jBatchState = newState.jBatchState;
  if (jBatchState) dropExpiredCounterDisputes(newState, jBatchState);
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

  const next = nextBroadcast(jBatchState, Math.floor(newState.timestamp / 1000));
  if (!next) return { newState, outputs, jOutputs };
  const { selected, remainder, disputePriority, recoveryIndex } = next;
  refreshBroadcastDisputeArguments(selected, newState, env, bookIntentSlot);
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
  commitBroadcast(jBatchState, newState.timestamp, entityTx, prepared, selected, remainder, recoveryIndex);
  // IMPORTANT: do not advance entityNonce optimistically here.
  // If network submission fails, optimistic increment causes permanent nonce desync.
  // entityNonce is advanced only when HankoBatchProcessed is observed.

  addMessage(newState, `📤 Batch (${prepared.opCount} ops) → hashesToSign [nonce=${prepared.nextNonce}]`);
  if (disputePriority) {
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
