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

import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { JurisdictionConfig } from '../../../../protocol/config/jurisdiction-config';
import { requireUsableContractAddress } from '../../../../jurisdiction/machine/contract-address';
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
  type SentJBatch,
} from '../../../../jurisdiction/machine/batch';
import { validateBatchFeeOverrides } from '../../../../jurisdiction/machine/batch-validation';
import { dropRefusedOps, hasRefusedSentBatchOps } from '../../dispute-finalize-guards';
import {
  canSupersedeInitialBodyExitWithDirectFinalize,
  isInitialBodyExitFinalization,
} from '../dispute/finalize-proof';
import { latchDisputeFinalize } from '../dispute/shared';
import { disputeProofFreshness, isUsableFreshness } from '../dispute/start-hanko';
import { hashProofBodyStruct } from '../../../../protocol/dispute/proof-builder';
import { moveOps, ORDINARY_FAMILIES } from './j-batch-reserve-admission';
import { readConfiguredJurisdiction } from './configured-jurisdiction';
import type { EntityTxReducerResult, EntityTxHandler } from '../../apply';
import { createStructuredLogger, shortHash, shortId } from '../../../../support/logger';
import { getEntityLeaderState } from '../../../consensus/leader';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { scheduleDisputeDeadline } from '../../../scheduler';
import { MAX_SAFE_UNIX_MS, toUnixMs } from '../../../../protocol/units';
import { refuse } from '../../processing/failures';
import { requireBoundaryUint } from '../../../../protocol/boundary-validation';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

/** Who submits the batch and on which chain. An Entity that cannot send yet says why and keeps its draft. */
const resolveBroadcastContext = (
  state: EntityState,
  env: EntityRuntimeContext,
): { jurisdiction: JurisdictionConfig; signerId: string } | undefined => {
  const jurisdiction = readConfiguredJurisdiction(env, state, {
    missing: 'No jurisdiction configured for this entity',
    unavailable: 'Jurisdiction unavailable',
  }, config => config);
  if (!jurisdiction) return undefined;
  state.config = { ...state.config, jurisdiction };
  if (!BigInt(jurisdiction.chainId ?? 0)) {
    addMessage(state, '❌ Missing chainId');
    return undefined;
  }
  const signerId = getEntityLeaderState(state).activeValidatorId;
  if (!signerId) {
    addMessage(state, '❌ No signerId available');
    return undefined;
  }
  return { jurisdiction, signerId };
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
  canBroadcastFinalization?: (proof: JBatch['disputeFinalizations'][number]) => boolean,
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
        proof => (proof.submitNotBeforeTimestamp === undefined || proof.submitNotBeforeTimestamp <= nowSec)
          && (!canBroadcastFinalization || canBroadcastFinalization(proof)),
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

/** The batch in flight, sent for this generation once the board has signed its hash. */
export const submitSentBatch = (
  { entityId, timestamp }: EntityState,
  { batch, batchHash, encodedBatch, entityNonce }: SentJBatch,
  batchGeneration: number,
  feeOverrides: SentJBatch['feeOverrides'],
  { jurisdictionName, signerId }: { jurisdictionName: string; signerId: string },
  contextSuffix = '',
): Pick<EntityTxReducerResult, 'jOutputs' | 'hashesToSign'> => ({
  jOutputs: [{
    jurisdictionName,
    jTxs: [{
      type: 'batch',
      entityId,
      data: {
        batch: cloneJBatch(batch),
        batchHash,
        encodedBatch,
        entityNonce,
        batchGeneration,
        ...(feeOverrides ? { feeOverrides: { ...feeOverrides } } : {}),
        batchSize: batchOpCount(batch),
        signerId,
      },
      timestamp,
    }],
  }],
  hashesToSign: [{
    hash: batchHash,
    type: 'jBatch',
    context: `jBatch:${entityId.slice(-4)}:nonce:${entityNonce}${contextSuffix}`,
  }],
});

/** Sign off the selected operations as the one batch in flight and leave the rest in the draft. */
const commitBroadcast = (
  state: EntityState,
  jBatchState: JBatchState,
  feeOverrides: SentJBatch['feeOverrides'],
  { jurisdiction, signerId }: { jurisdiction: JurisdictionConfig; signerId: string },
  { batchClass, selected, draft, recoveryBatches }: NextBroadcast,
): Omit<EntityTxReducerResult, 'newState' | 'outputs'> => {
  const { entityId, timestamp } = state;
  const depositoryAddress = requireUsableContractAddress('depository', jurisdiction.depositoryAddress);
  requireUsableContractAddress('entity_registry', jurisdiction.entityRegistryAddress);
  const nextNonce = BigInt(jBatchState.entityNonce ?? 0) + 1n;
  assertJBatchWithinContractLimits(selected, 'j_broadcast');
  const encodedBatch = encodeJBatch(selected);
  const batchHash = computeBatchHankoHash(
    BigInt(jurisdiction.chainId ?? 0), depositoryAddress, entityId, encodedBatch, nextNonce,
  );
  const batchSize = batchOpCount(selected);
  const batchGeneration = jBatchState.broadcastCount + 1;
  const entityNonce = requireBoundaryUint(nextNonce, 'J_BROADCAST_ENTITY_NONCE_INVALID');
  jBatchActionLog.debug('broadcast.submit', {
    entity: shortId(entityId),
    jurisdiction: jurisdiction.name,
    batchSize,
    nonce: nextNonce.toString(),
    batchHash: shortHash(batchHash),
  });
  const sentBatch: SentJBatch = {
    batch: cloneJBatch(selected),
    batchHash,
    encodedBatch,
    entityNonce,
    firstSubmittedAt: timestamp,
    lastSubmittedAt: 0,
    submitAttempts: 0,
    ...(feeOverrides ? { feeOverrides: { ...feeOverrides } } : {}),
  };
  jBatchState.sentBatch = sentBatch;
  jBatchState.batch = draft;
  if (recoveryBatches.length === 0) delete jBatchState.recoveryBatches;
  else jBatchState.recoveryBatches = recoveryBatches;
  if (batchClass === 'dispute') jBatchState.ordinaryNext = true;
  else if (batchClass === 'ordinary') delete jBatchState.ordinaryNext;
  // What stayed behind and needs no signature goes out when this batch ends, whatever class it has.
  if (hasAutomaticWork(jBatchState)) jBatchState.autoBroadcastDraft = true;
  else delete jBatchState.autoBroadcastDraft;
  // IMPORTANT: do not advance entityNonce optimistically here.
  // If network submission fails, optimistic increment causes permanent nonce desync.
  // entityNonce is advanced only when HankoBatchProcessed is observed.
  jBatchState.broadcastCount = batchGeneration;
  jBatchState.lastBroadcast = timestamp;
  jBatchState.status = 'sent';

  addMessage(state, `📤 Batch (${batchSize} ops) → hashesToSign [nonce=${nextNonce}]`);
  if (batchClass !== 'ordinary') {
    addMessage(state, '⚖️ Dispute operations broadcast before ordinary queued operations');
  }
  return submitSentBatch(state, sentBatch, batchGeneration, feeOverrides, { jurisdictionName: jurisdiction.name, signerId });
};

/**
 * Retire unselected `'stale'`/`'no_domain'` counter-finalizations that sit beside
 * a preserved initial-body reserve exit (`sig === '0x' && finalNonce === active.initialNonce`)
 * so they can neither block an intermediate usable proof (`N4`) nor mask a future due time (`D + 1`).
 */
const retireStaleCounterFinalizations = (
  env: EntityRuntimeContext,
  state: EntityState,
  jBatchState: JBatchState,
): Set<string> => {
  const entries = jBatchState.batch.disputeFinalizations;
  if (entries.length < 2) return new Set<string>();
  const accountsWithInitialExit = new Set<string>();
  for (const entry of entries) {
    const accountId = String(entry.counterentity || '').toLowerCase();
    const active = state.accounts.get(accountId)?.activeDispute;
    if (active && active.selectedCounterNonce === undefined && isInitialBodyExitFinalization(entry, active)) {
      accountsWithInitialExit.add(accountId);
    }
  }
  if (accountsWithInitialExit.size === 0) return new Set<string>();
  const retiredAccounts = new Set<string>();
  jBatchState.batch.disputeFinalizations = entries.filter((proof) => {
    const accountId = String(proof.counterentity || '').toLowerCase();
    if (!accountsWithInitialExit.has(accountId) || proof.sig === '0x') return true;
    const account = state.accounts.get(accountId);
    const active = account?.activeDispute;
    if (!account || !active || active.selectedCounterNonce !== undefined) return true;
    if (isInitialBodyExitFinalization(proof, active)) return true;
    const freshness = disputeProofFreshness(state, account, accountId, {
      nonce: proof.finalNonce,
      proposerIsLeft: proof.proposerIsLeft,
      proofBodyHash: hashProofBodyStruct(proof.finalProofbody),
      hanko: proof.sig,
    }, env);
    if (isUsableFreshness(freshness)) return true;
    retiredAccounts.add(accountId);
    return false;
  });
  return retiredAccounts;
};

const reconcileRetiredFinalizationAccounts = (
  env: EntityRuntimeContext,
  state: EntityState,
  retiredAccounts: ReadonlySet<string>,
  selectedFinalizations: readonly JBatch['disputeFinalizations'][number][],
): void => {
  if (retiredAccounts.size === 0) return;
  const sentAccounts = new Set(selectedFinalizations.map(p => String(p.counterentity || '').toLowerCase()));
  const nowMs = toUnixMs(Number(state.timestamp || 0));
  const wakeAt = nowMs < MAX_SAFE_UNIX_MS ? toUnixMs(nowMs + 1) : toUnixMs(MAX_SAFE_UNIX_MS);
  for (const accountId of retiredAccounts) {
    const account = getEntityAccountForWrite(state.accounts, accountId);
    const active = account?.activeDispute;
    if (!account || !active) continue;
    const finalizeQueued = sentAccounts.has(accountId);
    if ((active.finalizeQueued ?? false) !== finalizeQueued) {
      latchDisputeFinalize(env, accountId, account, active, finalizeQueued);
    }
    if (!finalizeQueued && state.crontabState) scheduleDisputeDeadline(state.crontabState, accountId, wakeAt);
  }
};

const buildCanBroadcastFinalization = (
  env: EntityRuntimeContext,
  state: EntityState,
  nowSec: number,
) => (proof: JBatch['disputeFinalizations'][number]): boolean => {
  const accountId = String(proof.counterentity || '').toLowerCase();
  const account = state.accounts.get(accountId);
  const active = account?.activeDispute;
  if (!account || !active || active.selectedCounterNonce !== undefined) return true;
  if (!isInitialBodyExitFinalization(proof, active)) return true;
  return !canSupersedeInitialBodyExitWithDirectFinalize(env, state, account, accountId, nowSec);
};

export const handleJBroadcast: EntityTxHandler<'j_broadcast'> = (newState, { data }, env) => {
  const { feeOverrides } = data;
  const automatic = data.automatic === true;
  if (feeOverrides !== undefined) validateBatchFeeOverrides(feeOverrides, 'J_BROADCAST_FEES');
  const skipped = { newState, outputs: [] };
  const { jBatchState } = newState;
  const assertNothingInFlight = (): void => {
    const sent = jBatchState?.sentBatch;
    if (sent) throw refuse('SENT_BATCH_PENDING', `nonce=${sent.entityNonce}`, `attempts=${sent.submitAttempts}`);
  };

  // A sentBatch holding an expired counter-dispute or disputed/stale settlement
  // would revert on every retry; defer superseding it until after we scrub the
  // existing draft/recovery batches so refused draft ops are not promoted.
  // Healthy in-flight batches still reject untouched before mutating the draft.
  if (jBatchState?.sentBatch) {
    // Nobody waits for an answer to this request, and the end of the batch in flight sends the same work.
    if (automatic && hasAutomaticWork(jBatchState)) jBatchState.autoBroadcastDraft = true;
    if (!hasRefusedSentBatchOps(newState)) {
      if (automatic) return skipped;
      assertNothingInFlight();
    }
  }

  // An Entity's own wake can broadcast before it ever had a draft: no draft is an empty draft.
  // dropRefusedOps scrubs draft + recoveryBatches (requireObservedOnChain = false) first,
  // then calls scrubRefusedSentBatch (requireObservedOnChain = true).
  dropRefusedOps(env, newState);
  assertNothingInFlight();
  if (!jBatchState || !hasJBatchWork(jBatchState)) {
    addMessage(newState, 'ℹ️ j_broadcast skipped: jBatch is empty');
    return skipped;
  }

  const context = resolveBroadcastContext(newState, env);
  if (!context) return skipped;

  const retiredAccounts = retireStaleCounterFinalizations(env, newState, jBatchState);
  const nowSec = Math.floor(newState.timestamp / 1000);
  const next = nextBroadcast(jBatchState, nowSec, automatic, buildCanBroadcastFinalization(env, newState, nowSec));
  reconcileRetiredFinalizationAccounts(env, newState, retiredAccounts, next?.selected.disputeFinalizations ?? []);
  if (!next) return skipped;
  return { ...skipped, ...commitBroadcast(newState, jBatchState, feeOverrides, context, next) };
};
