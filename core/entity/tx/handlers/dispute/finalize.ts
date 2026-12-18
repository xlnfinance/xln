import type { AccountReplica } from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { requireAccountClauseEvaluatorAddress } from '../../../../account/consensus/helpers';
import { shortId } from '../../../../support/logger';
import { haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import {
  disputeLog,
  replaceDisputeRecovery,
  warnDisputeUnlessQuiet,
} from './shared';
import { admitDisputeFinalize } from './finalize-admission';
import { proofBodyRevealDeadline } from './start-admission';
import { scheduleHook } from '../../../scheduler';
import {
  countDeferredHashLadderReveals,
  flushDeferredHashLadderReveals,
  refreshCrossJurisdictionTargetRecovery,
} from '../../j-events-htlc';
import {
  buildFinalProofPayload,
  selectFinalProof,
  verifyCounterProofIdentity,
  type FinalProofPayload,
  type FinalProofSelection,
} from './finalize-proof';
import {
  toUnixMs,
  toUnixS,
  type UnixS,
  unixMsToUnixSFloor,
  unixSToUnixMsClamped,
} from '../../../../protocol/units';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';

type FinalizeTx = Extract<EntityTx, { type: 'disputeFinalize' }>;

const finalizeRetryDelayMs = (nowMs: number, timeoutSec: number): number => {
  if (timeoutSec <= 0) return 1_000;
  const timeoutMs = unixSToUnixMsClamped(toUnixS(timeoutSec));
  if (nowMs < timeoutMs) return 1_000;
  return Math.min(30_000, Math.max(1_000, Math.floor((nowMs - timeoutMs) / 2) + 1_000));
};

/**
 * Timing gate mirrors Account.sol:
 * - no Payments or Pulls: the non-starter may immediately accept the state
 *   selected and signed by the starter; its fresh outer Hanko makes that mutual consent
 * - the starter has no fresh response from its peer and therefore waits T
 * - Payments or Pulls present: both wait strictly after max(T, every signed reveal deadline)
 * Role is security authority, not presentation metadata. Never collapse these
 * branches into a generic fast path.
 */
const resolveFinalizeSubmitNotBefore = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
  selection: FinalProofSelection,
): UnixS | null | undefined => {
  const activeDispute = account.activeDispute;
  if (!activeDispute) {
    throw haltRuntimeFailure('DISPUTE_FINALIZE_ACTIVE_MISSING', `DISPUTE_FINALIZE_ACTIVE_MISSING:${counterpartyId}`);
  }
  const timeoutSec = toUnixS(Number(activeDispute.disputeTimeout || 0));
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(state.timestamp || 0)));

  const revealDeadline = proofBodyRevealDeadline(
    selection.finalProofbody,
    requireAccountClauseEvaluatorAddress(env.state, account.state),
  );
  const awaitsReveal = revealDeadline !== undefined;
  const callerIsLeft = account.state.leftEntity === state.entityId;
  const callerIsStarter = callerIsLeft === activeDispute.startedByLeft;
  const hasSelectedCounterProof = activeDispute.selectedCounterNonce !== undefined;
  const baseSubmitAt = awaitsReveal ? Math.max(timeoutSec, revealDeadline) + 1 : timeoutSec;
  // Mirror Court._starterMinFinalizeTime: starter grants the non-starter an
  // exclusive response window from max(T, revealDeadline) + 1 whenever either a
  // counter-proof was selected or the ProofBody includes Payments or Pulls.
  const nonStarterGrace = callerIsStarter && (hasSelectedCounterProof || awaitsReveal)
    ? (activeDispute.startedByLeft
        ? Number(selection.finalProofbody.rightResponseSeconds || 0)
        : Number(selection.finalProofbody.leftResponseSeconds || 0))
    : 0;
  const submitAt = baseSubmitAt + nonStarterGrace;
  if (awaitsReveal && nowSec < submitAt) {
    if (state.crontabState) scheduleHook(state.crontabState, {
      id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
      triggerAt: unixSToUnixMsClamped(toUnixS(submitAt)),
      type: 'dispute_deadline', data: { accountId: counterpartyId },
    });
    addMessage(state, `⏳ Finalization waits until ${submitAt}`);
    return undefined;
  }
  if (
    awaitsReveal
    && selection.shouldUseCounterProof
    && activeDispute.selectedCounterNonce === undefined
  ) {
    const nowMs = toUnixMs(Number(state.timestamp ?? 0));
    const retryDelayMs = finalizeRetryDelayMs(nowMs, timeoutSec);
    if (state.crontabState) scheduleHook(state.crontabState, {
      id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
      triggerAt: toUnixMs(nowMs + retryDelayMs),
      type: 'dispute_deadline',
      data: { accountId: counterpartyId },
    });
    addMessage(state, '⏳ Counter-proof must be locked on-chain before finalization');
    return undefined;
  }
  if (timeoutSec > 0 && nowSec >= submitAt) {
    return awaitsReveal || callerIsStarter || hasSelectedCounterProof ? toUnixS(submitAt) : null;
  }
  if (hasSelectedCounterProof && callerIsStarter && nowSec >= timeoutSec && nowSec < submitAt) {
    if (state.crontabState) scheduleHook(state.crontabState, {
      id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
      triggerAt: unixSToUnixMsClamped(toUnixS(submitAt)),
      type: 'dispute_deadline', data: { accountId: counterpartyId },
    });
    addMessage(state, `⏳ Starter waits for non-starter counter-proof grace until ${submitAt}`);
    return undefined;
  }
  // Once Solidity has selected a registered counter-proof, neither side may
  // execute it before T—even when its ProofBody has no Payments or Pulls. The immediate
  // non-starter path below applies only to the starter-selected initial state.
  if (hasSelectedCounterProof) {
    addMessage(state, `❌ selected counter-proof cannot finalize before timeout: nowSec=${nowSec}, timeoutSec=${timeoutSec}`);
    return undefined;
  }
  if (!awaitsReveal) {
    if (!callerIsStarter) return null;
  }

  addMessage(
    state,
    `❌ disputeFinalize too early: nowSec=${nowSec}, timeoutSec=${timeoutSec}` +
      `${awaitsReveal ? ', awaits reveals' : ', starter-unilateral'}`,
  );
  warnDisputeUnlessQuiet(env, 'finalize.too_early', {
    counterparty: shortId(counterpartyId),
    nowSec,
    timeoutSec,
    awaitsReveal,
  });
  return undefined;
};

const queueDisputeFinalize = (
  state: EntityState,
  proof: FinalProofPayload,
  submitNotBeforeTimestamp: UnixS | null,
): void => {
  const jBatchState = state.jBatchState;
  if (!jBatchState) {
    throw haltRuntimeFailure('DISPUTE_FINALIZE_BATCH_STATE_MISSING', 'DISPUTE_FINALIZE_BATCH_STATE_MISSING');
  }
  jBatchState.batch.disputeFinalizations.push({
    ...proof,
    ...(submitNotBeforeTimestamp === null ? {} : { submitNotBeforeTimestamp }),
  });
};

const selectedCrossJurisdictionRecoveryIsReady = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
): boolean => {
  const active = account.activeDispute;
  if (!active) {
    throw haltRuntimeFailure('DISPUTE_FINALIZE_ACTIVE_MISSING', `DISPUTE_FINALIZE_ACTIVE_MISSING:${counterpartyId}`);
  }
  const current = active.crossJurisdictionRecovery;
  if (!current) return true;
  const plan = refreshCrossJurisdictionTargetRecovery(
    state,
    account,
    counterpartyId,
    current,
  );
  replaceDisputeRecovery(env, counterpartyId, account, plan?.recovery);
  if (!plan) return true;
  const missing = plan.recovery.requiredPullIds.filter(
    (pullId) => !Object.hasOwn(plan.recovery.resultsByPullId, pullId),
  );
  if (missing.length === 0) return true;
  const timeoutSec = toUnixS(Number(active.disputeTimeout || 0));
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(state.timestamp || 0)));
  // One canonical clock: the signed Target slot remains writable until the
  // local on-chain disputeTimeout. Before it, missing ports wait; at/after it,
  // ClauseEvaluator deterministically reads the latest target slot or zero.
  if (timeoutSec > 0 && nowSec >= timeoutSec) return true;
  if (state.crontabState) {
    scheduleHook(state.crontabState, {
      id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
      triggerAt: toUnixMs(toUnixMs(Number(state.timestamp ?? 0)) + 1000),
      type: 'dispute_deadline',
      data: { accountId: counterpartyId },
    });
  }
  addMessage(
    state,
    `⏳ disputeFinalize waiting for ${missing.length} cross-j source result(s) ` +
      `required by the selected proof (nowSec=${nowSec}, timeoutSec=${timeoutSec})`,
  );
  return false;
};

/** Flush pending hash-ladder reveals before disputeFinalize can enter jBatch. */
const deferFinalizeForPendingReveals = (
  state: EntityState,
  outputs: EntityInput[],
  counterpartyId: string,
  account: AccountReplica,
): boolean => {
  // Pull every mutable witness into the draft before deciding. A sent batch is
  // immutable, so its deferred witnesses remain counted and keep finalization
  // out of the draft until the acknowledgement releases them.
  flushDeferredHashLadderReveals(state);
  const pendingReveals =
    (state.jBatchState?.batch.hashLadderRegistrations.length ?? 0)
    + countDeferredHashLadderReveals(state);
  if (pendingReveals <= 0) return false;
  const firstValidator = state.config.validators?.[0];
  if (firstValidator) {
    outputs.push({
      entityId: state.entityId,
      signerId: firstValidator,
      entityTxs: [{ type: 'j_broadcast', data: {} }],
    });
  }
  if (state.crontabState) {
    const timeoutSec = toUnixS(Number(account.activeDispute?.disputeTimeout || 0));
    const nowMs = toUnixMs(Number(state.timestamp ?? 0));
    const timeoutMs = timeoutSec > 0
      ? unixSToUnixMsClamped(timeoutSec)
      : toUnixMs(nowMs + 1000);
    const triggerAt = nowMs >= timeoutMs
      ? toUnixMs(nowMs + 1000)
      : toUnixMs(Math.min(toUnixMs(nowMs + 1000), timeoutMs));
    scheduleHook(state.crontabState, {
      id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
      triggerAt,
      type: 'dispute_deadline',
      data: { accountId: counterpartyId },
    });
  }
  addMessage(
    state,
    `⏳ disputeFinalize deferred: ${pendingReveals} hashLadderReveal(s) must broadcast first`,
  );
  return true;
};

export const handleDisputeFinalize = async (
  entityState: EntityState,
  entityTx: FinalizeTx,
  env: EntityRuntimeContext,
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[] }> => {
  const counterpartyId = entityTx.data.counterpartyEntityId;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  disputeLog.debug('finalize.begin', {
    entity: shortId(entityState.entityId),
    counterparty: shortId(counterpartyId),
  });
  const account = admitDisputeFinalize(env, newState, entityTx);
  if (!account) return { newState, outputs };
  const selection = selectFinalProof(
    entityState,
    newState,
    account,
    counterpartyId,
    env,
  );
  if (!selection) return { newState, outputs };
  if (!selectedCrossJurisdictionRecoveryIsReady(
    env,
    newState,
    account,
    counterpartyId,
  )) {
    return { newState, outputs };
  }
  verifyCounterProofIdentity(entityState, account, counterpartyId, selection);
  const finalProof = buildFinalProofPayload(
    newState,
    account,
    counterpartyId,
    selection,
    env,
  );
  disputeLog.debug('finalize.proof_selected', {
    counterparty: shortId(counterpartyId),
    mode: selection.shouldUseCounterProof ? 'counter' : 'unilateral',
    timeout: account.activeDispute?.disputeTimeout,
    initialNonce: finalProof.initialNonce,
    finalNonce: finalProof.finalNonce,
    finalNonceSource: selection.finalNonceSource,
  });
  const submitNotBeforeTimestamp = resolveFinalizeSubmitNotBefore(
    newState,
    account,
    counterpartyId,
    env,
    selection,
  );
  if (submitNotBeforeTimestamp === undefined) {
    return { newState, outputs };
  }
  // F3: never co-batch hash-ladder reveals with finalize. A chain tip still
  // before disputeTimeout reverts RevealWindowActive and drops the reveal
  // with the finalize in the same processBatch. Flush reveals via j_broadcast.
  if (deferFinalizeForPendingReveals(newState, outputs, counterpartyId, account)) {
    return { newState, outputs };
  }
  queueDisputeFinalize(
    newState,
    finalProof,
    submitNotBeforeTimestamp,
  );
  if (!account.activeDispute) {
    throw new Error(`DISPUTE_FINALIZE_ACTIVE_ACCOUNT_MISSING:${counterpartyId}`);
  }
  applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
    type: 'replaceDisputeLifecycle',
    status: account.status,
    activeDispute: { ...account.activeDispute, finalizeQueued: true },
  });
  disputeLog.debug('finalize.jbatch_queued', {
    entity: shortId(entityState.entityId),
    counterparty: shortId(counterpartyId),
    mode: selection.shouldUseCounterProof ? 'counter' : 'unilateral',
  });
  const description = entityTx.data.description;
  addMessage(
    newState,
    `⚖️ Dispute finalized vs ${counterpartyId.slice(-4)} ${description ? `(${description})` : ''} - use jBroadcast to commit`,
  );
  return { newState, outputs };
};
