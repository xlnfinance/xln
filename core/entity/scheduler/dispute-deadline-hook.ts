import type {
  CrontabExecutionContext,
  EntityTransitionContext,
  ScheduledHook,
} from './types';
import { createStructuredLogger, shortId } from '../../support/logger';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { scheduleHook } from './hook-state';
import { HELD_RETRY_MS } from './wake/scheduled-wake-validation';
import type { DueHookPlan } from './due-hook-types';
import {
  MAX_SAFE_UNIX_MS,
  toUnixMs,
  toUnixS,
  unixMsToUnixSFloor,
  unixSToUnixMsClamped,
} from '../../protocol/units';
import { requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import { classifyCounterProofRoute } from '../tx/handlers/dispute/start-hanko';
import { hasRefusedSentBatchOps } from '../tx/dispute-finalize-guards';
import {
  canSupersedeInitialBodyExitWithDirectFinalize,
  hasActiveQueuedCounterDispute,
  isIdenticalClauseFreeDisputeBody,
  isInitialBodyExitFinalization,
  selectFinalProof,
  verifyCounterProofIdentity,
} from '../tx/handlers/dispute/finalize-proof';
import { batchAddCounterDispute, initJBatch } from '../../jurisdiction/machine/batch';
import { addMessage } from '../frame-events';
import type { EntityRuntimeContext } from '../runtime-context';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import type { AccountReplica } from '../../types/account';
import type { EntityState } from '../types';

const crontabLog = createStructuredLogger('entity.crontab');

const retryDisputeDeadline = (
  replica: EntityTransitionContext,
  hook: ScheduledHook & { type: 'dispute_deadline' },
  retryMs: number,
): void => {
  if (!replica.state.crontabState) return;
  const nowMs = toUnixMs(Number(replica.state.timestamp));
  const triggerAt = retryMs > MAX_SAFE_UNIX_MS - nowMs ? toUnixMs(MAX_SAFE_UNIX_MS) : toUnixMs(nowMs + retryMs);
  scheduleHook(replica.state.crontabState, {
    id: hook.id,
    triggerAt,
    type: 'dispute_deadline',
    data: { accountId: hook.data.accountId },
  });
};

const setDisputeFinalizeQueued = (
  env: EntityRuntimeContext,
  accountId: string,
  account: AccountReplica,
  finalizeQueued: boolean,
): void => {
  const activeDispute = account.activeDispute;
  if (!activeDispute) throw new Error(`DISPUTE_DEADLINE_ACTIVE_ACCOUNT_MISSING:${accountId}`);
  applyEntityAccountEnvelopeUpdate(env, accountId, account, {
    type: 'replaceDisputeLifecycle',
    status: account.status,
    activeDispute: { ...activeDispute, finalizeQueued },
  });
};

const findQueuedDisputeFinalizations = (
  replica: EntityTransitionContext,
  accountId: string,
) => {
  const accountIdNorm = accountId.toLowerCase();
  const draft = replica.state.jBatchState?.batch?.disputeFinalizations || [];
  const sent = replica.state.jBatchState?.sentBatch?.batch?.disputeFinalizations || [];
  const matchingDraft = draft.filter(
    entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm,
  );
  const draftHasFinalize = matchingDraft.length > 0;
  const sentHasFinalize = sent.some(
    entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm,
  );
  const readyCandidates = matchingDraft.map((entry) => {
    const readyAt = Number(entry?.submitNotBeforeTimestamp ?? 0);
    return readyAt > 0 ? readyAt : 0;
  });
  const queuedReadyAtSec = readyCandidates.length === 0 ? undefined : Math.min(...readyCandidates);
  return { draftHasFinalize, sentHasFinalize, queuedReadyAtSec };
};

const scrubOtherDisputeFinalizations = (
  batch: NonNullable<EntityState['jBatchState']>['batch'],
  accountId: string,
  active: NonNullable<AccountReplica['activeDispute']>,
): void => {
  const accountIdNorm = accountId.toLowerCase();
  batch.disputeFinalizations = batch.disputeFinalizations.filter(entry =>
    String(entry?.counterentity || '').toLowerCase() !== accountIdNorm
    || isInitialBodyExitFinalization(entry, active),
  );
};

const tryQueueLateCounterDispute = (
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  visible: AccountReplica,
  accountId: string,
  plan: DueHookPlan,
): boolean => {
  const active = visible.activeDispute;
  if (!active || active.selectedCounterNonce !== undefined) return false;
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(replica.state.timestamp || 0)));
  if (hasActiveQueuedCounterDispute(replica.state, accountId, nowSec, Number(active.disputeTimeout || 0))) return false;
  if ((visible.state.leftEntity === replica.state.entityId) === active.startedByLeft) return false;
  if (env.state.jReplicas.size === 0) return false;
  const selection = selectFinalProof(replica.state, replica.state, visible, accountId, env);
  if (
    !selection?.shouldUseCounterProof
    || isIdenticalClauseFreeDisputeBody(selection, active)
  ) return false;
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, visible.state);
  if (!classifyCounterProofRoute(replica.state, visible, accountId, selection, env, clauseEvaluator).needsCounterLockBeforeT) return false;
  verifyCounterProofIdentity(replica.state, visible, accountId, selection);
  const jBatchState = replica.state.jBatchState ??= initJBatch();
  // Preserve any initial-body exit (`sig === '0x' && finalNonce === active.initialNonce`)
  // until CounterDisputeRegistered is observed on-chain.
  scrubOtherDisputeFinalizations(jBatchState.batch, accountId, active);
  batchAddCounterDispute(jBatchState, {
    counterentity: accountId,
    initialNonce: active.initialNonce,
    initialProofbodyHash: active.initialProofbodyHash,
    counterNonce: selection.finalNonce,
    proposerIsLeft: selection.proposerIsLeft,
    counterProofbody: selection.finalProofbody,
    sig: selection.finalizeSig,
  });
  plan.shouldBroadcastQueuedDisputeFinalizations = true;
  addMessage(replica.state, `🛡️ Locked newer state N${selection.finalNonce} before dispute T`);
  return true;
};

const mayCloseAtOnce = (
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  visible: AccountReplica,
  accountId: string,
  nowSec: number,
  timeoutSec: number,
): boolean => canSupersedeInitialBodyExitWithDirectFinalize(env, replica.state, visible, accountId, nowSec, timeoutSec);

const tryHandleQueuedDisputeFinalization = (
  env: EntityRuntimeContext,
  hook: ScheduledHook & { type: 'dispute_deadline' },
  replica: EntityTransitionContext,
  context: CrontabExecutionContext,
  accountId: string,
  account: AccountReplica,
  nowMs: number,
  nowSec: number,
  plan: DueHookPlan,
): boolean => {
  const { draftHasFinalize, sentHasFinalize, queuedReadyAtSec } =
    findQueuedDisputeFinalizations(replica, accountId);
  if (!account.activeDispute) throw new Error(`DISPUTE_DEADLINE_WRITE_ACCOUNT_MISSING:${accountId}`);
  if (sentHasFinalize || replica.state.jBatchState?.sentBatch) {
    setDisputeFinalizeQueued(
      env,
      accountId,
      account,
      sentHasFinalize || (account.activeDispute.finalizeQueued ?? false),
    );
    context.accountChanges.add(accountId);
    if (hasRefusedSentBatchOps(replica.state, replica.state.jBatchState)) {
      plan.shouldBroadcastQueuedDisputeFinalizations = true;
    }
    const quarantined = replica.state.jBatchState?.sentBatch?.terminalFailure !== undefined;
    // Back off quarantined sent batches (60s vs 1s), clamped to the earliest queued
    // future ready time so an in-flight batch never overshoots an upcoming exit deadline.
    const readyRetryMs = !sentHasFinalize && queuedReadyAtSec !== undefined && queuedReadyAtSec > nowSec
      ? Math.max(1, unixSToUnixMsClamped(toUnixS(queuedReadyAtSec)) - nowMs)
      : undefined;
    const retryMs = quarantined
      ? 60_000
      : readyRetryMs !== undefined
        ? Math.min(1000, readyRetryMs)
        : 1000;
    retryDisputeDeadline(replica, hook, retryMs);
    crontabLog.debug('dispute.deferred_sent_batch', {
      account: shortId(accountId),
      retryMs,
      ...(quarantined ? { quarantined: true } : {}),
    });
    return true;
  }
  if (!draftHasFinalize) return false;
  const activeDispute = account.activeDispute;
  const draftBatch = replica.state.jBatchState?.batch;
  const timeoutSec = Number(activeDispute.disputeTimeout || 0);
  if (draftBatch && activeDispute.selectedCounterNonce === undefined) {
    const accountIdNorm = accountId.toLowerCase();
    const matchingDraft = draftBatch.disputeFinalizations.filter(
      entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm,
    );
    const onlyInitialBodyExit = matchingDraft.every(entry => isInitialBodyExitFinalization(entry, activeDispute));
    if (
      onlyInitialBodyExit
      && canSupersedeInitialBodyExitWithDirectFinalize(env, replica.state, account, accountId, nowSec, timeoutSec)
    ) {
      if (plan.disputeFinalizeCounterparties.size > 0) {
        retryDisputeDeadline(replica, hook, 1);
        return true;
      }
      // Keep the initial-body exit in draft until queueDisputeFinalize atomically replaces it.
      return false;
    }
  }
  if (queuedReadyAtSec !== undefined && queuedReadyAtSec > nowSec) {
    const readyAtMs = unixSToUnixMsClamped(toUnixS(queuedReadyAtSec));
    const retryMs = Math.max(1, readyAtMs - nowMs);
    retryDisputeDeadline(replica, hook, retryMs);
    crontabLog.debug('dispute.wait_queued_ready', {
      account: shortId(accountId),
      nowSec,
      readyAtSec: queuedReadyAtSec,
      retryMs,
    });
    return true;
  }
  setDisputeFinalizeQueued(env, accountId, account, true);
  context.accountChanges.add(accountId);
  plan.shouldBroadcastQueuedDisputeFinalizations = true;
  return true;
};

export const processDisputeDeadlineHook = (
  env: EntityRuntimeContext,
  hook: ScheduledHook & { type: 'dispute_deadline' },
  replica: EntityTransitionContext,
  context: CrontabExecutionContext,
  currentJBlock: number,
  plan: DueHookPlan,
): void => {
  const { accountId } = hook.data;
  const visible = replica.state.accounts.get(accountId);
  if (visible?.status === 'dispute_preparing') {
    plan.disputePrepareCounterparties.set(accountId, 'auto-prepare-dispute-after-secret-ack-timeout');
    return;
  }
  if (!visible?.activeDispute) return;
  if (replica.state.hubRebalanceConfig?.disputeAutoFinalizeMode === 'ignore') return;
  if (context.namedHooks?.has(hook.id) === false) {
    retryDisputeDeadline(replica, hook, HELD_RETRY_MS);
    return;
  }
  const timeoutSec = Number(visible.activeDispute.disputeTimeout || 0);
  const nowMs = toUnixMs(Number(replica.state.timestamp || 0));
  const nowSec = unixMsToUnixSFloor(nowMs);
  if (visible.activeDispute.observedOnChain !== true || timeoutSec <= 0) {
    retryDisputeDeadline(replica, hook, 5000);
    crontabLog.debug('dispute.wait_onchain_start', {
      account: shortId(accountId),
      retryMs: 5000,
    });
    return;
  }
  // One wake at T: a secret learnt meanwhile goes on chain by its own derived deadline.
  // If a peer rotated its board after DisputeStarted (current -> grace), queue the
  // missing counterDispute here before T rather than sleeping until T with no lock.
  if (nowSec < timeoutSec && !mayCloseAtOnce(env, replica, visible, accountId, nowSec, timeoutSec)) {
    tryQueueLateCounterDispute(env, replica, visible, accountId, plan);
    retryDisputeDeadline(replica, hook, timeoutSec * 1000 - nowMs);
    crontabLog.debug('dispute.wait_timeout', { account: shortId(accountId), nowSec, timeoutSec, currentJBlock });
    return;
  }
  const account = getEntityAccountForWrite(replica.state.accounts, accountId);
  if (!account?.activeDispute) throw new Error(`DISPUTE_DEADLINE_WRITE_ACCOUNT_MISSING:${accountId}`);
  if (tryHandleQueuedDisputeFinalization(env, hook, replica, context, accountId, account, nowMs, nowSec, plan)) {
    return;
  }
  if (account.activeDispute.finalizeQueued) {
    // An abort/drop may remove the draft while leaving this local latch.
    setDisputeFinalizeQueued(env, accountId, account, false);
    context.accountChanges.add(accountId);
  }
  if (plan.disputeFinalizeCounterparties.size > 0) {
    // Depository intentionally accepts one defensive finalization per batch.
    // Retain every additional same-tick deadline instead of creating one
    // unprocessable Entity output that would roll back the whole frame.
    retryDisputeDeadline(replica, hook, 1);
    crontabLog.debug('dispute.deferred_finalize_slot', {
      account: shortId(accountId),
      retryMs: 1,
    });
    return;
  }
  plan.disputeFinalizeCounterparties.add(accountId);
};
