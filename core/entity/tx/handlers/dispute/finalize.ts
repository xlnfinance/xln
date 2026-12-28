import { automaticBroadcast } from '../j-batch/automatic-broadcast';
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
  warnDisputeUnlessQuiet,
} from './shared';
import { admitDisputeFinalize } from './finalize-admission';
import { proofBodyRevealDeadline } from './start-admission';
import { checkDisputeProofHankoFreshnessSync } from './start-hanko';
import { scrubDisputeFinalizationsForCounterparty } from '../../dispute-finalize-guards';
import { scheduleHook } from '../../../scheduler';
import {
  buildFinalProofPayload,
  isInitialBodyExitFinalization,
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

const deferFinalizeUntilCounterLock = (
  state: EntityState,
  counterpartyId: string,
  timeoutSec: UnixS,
): undefined => {
  if (timeoutSec > 0 && unixMsToUnixSFloor(toUnixMs(Number(state.timestamp ?? 0))) >= timeoutSec) {
    addMessage(state, '❌ Counter-proof can no longer be locked on-chain after dispute timeout');
    return undefined;
  }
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
};

const scheduleFinalizeWake = (
  state: EntityState,
  counterpartyId: string,
  submitAt: number,
  message: string,
): undefined => {
  if (state.crontabState) scheduleHook(state.crontabState, {
    id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
    triggerAt: unixSToUnixMsClamped(toUnixS(submitAt)),
    type: 'dispute_deadline', data: { accountId: counterpartyId },
  });
  addMessage(state, message);
  return undefined;
};

/**
 * Timing gate mirrors Account.sol:
 * - no Payments or Pulls: the non-starter may immediately accept the state
 *   selected and signed by the starter; its fresh outer Hanko makes that mutual consent
 * - the starter has no fresh response from its peer and therefore waits T
 * - Payments or Pulls present: both wait strictly after max(T, every reveal window)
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

  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  const revealDeadline = proofBodyRevealDeadline(
    selection.finalProofbody,
    clauseEvaluator,
    activeDispute.disputeStartTimestamp,
  );
  const awaitsReveal = revealDeadline !== undefined;
  const hasSelectedCounterProof = activeDispute.selectedCounterNonce !== undefined;
  const counterFreshness = selection.shouldUseCounterProof && !hasSelectedCounterProof
    ? checkDisputeProofHankoFreshnessSync(
        state,
        account,
        counterpartyId,
        selection.finalNonce,
        selection.proposerIsLeft,
        selection.finalProofbodyHash,
        selection.finalizeSig,
        env,
      )
    : 'current';
  const needsCounterLockBeforeT =
    awaitsReveal || (selection.shouldUseCounterProof && counterFreshness !== 'current');
  // At/after T, Court.sol:583 still accepts reveal-free `'grace'` proofs in 1-tx finalize.
  const blockedAfterTWithoutLock =
    awaitsReveal || (selection.shouldUseCounterProof && (counterFreshness === 'stale' || counterFreshness === 'no_domain'));
  const callerIsLeft = account.state.leftEntity === state.entityId;
  const callerIsStarter = callerIsLeft === activeDispute.startedByLeft;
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
    return scheduleFinalizeWake(state, counterpartyId, submitAt, `⏳ Finalization waits until ${submitAt}`);
  }
  if (selection.shouldUseCounterProof && activeDispute.selectedCounterNonce === undefined) {
    const pastT = timeoutSec > 0 && nowSec >= timeoutSec;
    if ((!pastT && needsCounterLockBeforeT) || (pastT && blockedAfterTWithoutLock)) {
      return deferFinalizeUntilCounterLock(state, counterpartyId, timeoutSec);
    }
  }
  if (timeoutSec > 0 && nowSec >= submitAt) {
    return awaitsReveal || callerIsStarter || hasSelectedCounterProof ? toUnixS(submitAt) : null;
  }
  if (hasSelectedCounterProof && callerIsStarter && nowSec >= timeoutSec && nowSec < submitAt) {
    return scheduleFinalizeWake(state, counterpartyId, submitAt, `⏳ Starter waits for non-starter counter-proof grace until ${submitAt}`);
  }
  // Once Solidity has selected a registered counter-proof, neither side may
  // execute it before T—even when its ProofBody has no Payments or Pulls. The immediate
  // non-starter path below applies only to the starter-selected initial state.
  if (hasSelectedCounterProof) {
    addMessage(state, `❌ selected counter-proof cannot finalize before timeout: nowSec=${nowSec}, timeoutSec=${timeoutSec}`);
    return undefined;
  }
  if (!awaitsReveal && !needsCounterLockBeforeT) {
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

const shouldPreserveInitialBodyExitOnQueue = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
  selection: FinalProofSelection,
): boolean => {
  if (!selection.shouldUseCounterProof || account.activeDispute?.selectedCounterNonce !== undefined) {
    return false;
  }
  return checkDisputeProofHankoFreshnessSync(
    state,
    account,
    counterpartyId,
    selection.finalNonce,
    selection.proposerIsLeft,
    selection.finalProofbodyHash,
    selection.finalizeSig,
    env,
  ) === 'grace';
};

const queueDisputeFinalize = (
  state: EntityState,
  proof: FinalProofPayload,
  submitNotBeforeTimestamp: UnixS | null,
  preserveInitialBodyExit = false,
  activeDispute?: NonNullable<AccountReplica['activeDispute']>,
): void => {
  const jBatchState = state.jBatchState;
  if (!jBatchState) {
    throw haltRuntimeFailure('DISPUTE_FINALIZE_BATCH_STATE_MISSING', 'DISPUTE_FINALIZE_BATCH_STATE_MISSING');
  }
  if (preserveInitialBodyExit && activeDispute) {
    const accountIdNorm = proof.counterentity.toLowerCase();
    // Retain any initial-body reserve exit beside a `'grace'` counter-finalize so expiry
    // between broadcast and inclusion never leaves the non-starter without a valid exit.
    jBatchState.batch.disputeFinalizations = jBatchState.batch.disputeFinalizations.filter(entry =>
      String(entry?.counterentity || '').toLowerCase() !== accountIdNorm
      || isInitialBodyExitFinalization(entry, activeDispute),
    );
  } else {
    // Atomically replace any preserved initial-body exit only after every guard and deferral passed.
    scrubDisputeFinalizationsForCounterparty(jBatchState.batch, proof.counterentity);
  }
  jBatchState.batch.disputeFinalizations.push({
    ...proof,
    ...(submitNotBeforeTimestamp === null ? {} : { submitNotBeforeTimestamp }),
  });
};

/** The window of a queued hash-ladder reveal is short: it leaves before disputeFinalize can enter jBatch. */
const deferFinalizeForPendingReveals = (
  state: EntityState,
  outputs: EntityInput[],
  counterpartyId: string,
  account: AccountReplica,
): boolean => {
  const pendingReveals = state.jBatchState?.batch.hashLadderRegistrations.length ?? 0;
  if (pendingReveals === 0) return false;
  const firstValidator = state.config.validators?.[0];
  if (firstValidator) {
    outputs.push({
      entityId: state.entityId,
      signerId: firstValidator,
      entityTxs: [automaticBroadcast()],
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
  verifyCounterProofIdentity(entityState, account, counterpartyId, selection);
  const finalProof = buildFinalProofPayload(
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
    shouldPreserveInitialBodyExitOnQueue(newState, account, counterpartyId, env, selection),
    account.activeDispute,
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
