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
import { hasRefusedSentBatchOps } from '../tx/dispute-finalize-guards';
import {
  canSupersedeInitialBodyExitWithDirectFinalize,
  findOpenCounterProof,
  isInitialBodyExitFinalization,
  queueCounterDispute,
  verifyCounterProofIdentity,
} from '../tx/handlers/dispute/finalize-proof';
import { latchDisputeFinalize, queuedForPeer } from '../tx/handlers/dispute/shared';
import { initJBatch } from '../../jurisdiction/machine/batch';
import { addMessage } from '../frame-events';
import type { EntityRuntimeContext } from '../runtime-context';
import type { AccountReplica } from '../../types/account';
import type { EntityState } from '../types';

const crontabLog = createStructuredLogger('entity.crontab');

type DisputeDeadlineHook = Extract<ScheduledHook, { type: 'dispute_deadline' }>;

/** One due deadline of one Account: what every step of the handler reads, and the plan that it fills. */
type DeadlinePass = Readonly<{
  env: EntityRuntimeContext;
  state: EntityState;
  context: CrontabExecutionContext;
  plan: DueHookPlan;
  accountId: string;
  nowMs: number;
  nowSec: number;
  retryAfter: (retryMs: number) => void;
}>;

const retryDisputeDeadline = (state: EntityState, hook: DisputeDeadlineHook, retryMs: number): void => {
  if (!state.crontabState) return;
  const nowMs = toUnixMs(Number(state.timestamp));
  const triggerAt = retryMs > MAX_SAFE_UNIX_MS - nowMs ? toUnixMs(MAX_SAFE_UNIX_MS) : toUnixMs(nowMs + retryMs);
  scheduleHook(state.crontabState, { ...hook, triggerAt });
};

const setDisputeFinalizeQueued = (
  { env, context, accountId }: DeadlinePass,
  account: AccountReplica,
  finalizeQueued: boolean,
): void => {
  const activeDispute = account.activeDispute;
  if (!activeDispute) throw new Error(`DISPUTE_DEADLINE_ACTIVE_ACCOUNT_MISSING:${accountId}`);
  latchDisputeFinalize(env, accountId, account, activeDispute, finalizeQueued);
  context.accountChanges.add(accountId);
};

const tryQueueLateCounterDispute = (
  { env, state, plan, accountId, nowSec }: DeadlinePass,
  visible: AccountReplica,
): void => {
  const open = findOpenCounterProof(env, state, visible, accountId, nowSec);
  if (!open?.route.needsCounterLockBeforeT) return;
  const { active, selection } = open;
  verifyCounterProofIdentity(state, visible, accountId, selection);
  // Preserve any initial-body exit (`sig === '0x' && finalNonce === active.initialNonce`)
  // until CounterDisputeRegistered is observed on-chain.
  const { batch } = state.jBatchState ??= initJBatch();
  batch.disputeFinalizations = batch.disputeFinalizations
    .filter(entry => entry.counterentity.toLowerCase() !== accountId.toLowerCase() || isInitialBodyExitFinalization(entry, active));
  queueCounterDispute(state, accountId, active, selection);
  plan.shouldBroadcastQueuedDisputeFinalizations = true;
  addMessage(state, `🛡️ Locked newer state N${selection.finalNonce} before dispute T`);
};

/** Whether the deadline is answered by a batch in flight or by a finalization that waits in the draft. */
const tryHandleQueuedDisputeFinalization = (
  pass: DeadlinePass,
  account: AccountReplica,
  active: NonNullable<AccountReplica['activeDispute']>,
): boolean => {
  const { env, state, plan, accountId, nowMs, nowSec, retryAfter } = pass;
  const sentBatch = state.jBatchState?.sentBatch;
  const { draft: drafted, sent } = queuedForPeer(state, accountId, 'disputeFinalizations');
  const readyAtSec = drafted.length === 0
    ? 0
    : Math.min(...drafted.map(entry => Math.max(0, Number(entry.submitNotBeforeTimestamp ?? 0))));
  // How long until the first drafted finalization may be submitted; 0 when it already may.
  const readyRetryMs = readyAtSec > nowSec ? Math.max(1, unixSToUnixMsClamped(toUnixS(readyAtSec)) - nowMs) : 0;
  if (sentBatch) {
    const isSent = sent.length > 0;
    setDisputeFinalizeQueued(pass, account, isSent || (active.finalizeQueued ?? false));
    if (hasRefusedSentBatchOps(state)) plan.shouldBroadcastQueuedDisputeFinalizations = true;
    // Back off quarantined sent batches (60s vs 1s), clamped to the earliest queued
    // future ready time so an in-flight batch never overshoots an upcoming exit deadline.
    const quarantined = sentBatch.terminalFailure !== undefined;
    const retryMs = quarantined ? 60_000 : !isSent && readyRetryMs > 0 ? Math.min(1_000, readyRetryMs) : 1_000;
    retryAfter(retryMs);
    crontabLog.debug('dispute.deferred_sent_batch', {
      account: shortId(accountId),
      retryMs,
      ...(quarantined ? { quarantined: true } : {}),
    });
    return true;
  }
  if (drafted.length === 0) return false;
  if (
    active.selectedCounterNonce === undefined
    && drafted.every(entry => isInitialBodyExitFinalization(entry, active))
    && canSupersedeInitialBodyExitWithDirectFinalize(env, state, account, accountId, nowSec)
  ) {
    // Keep the initial-body exit in draft until queueDisputeFinalize atomically replaces it.
    if (plan.disputeFinalizeCounterparties.size === 0) return false;
    retryAfter(1);
    return true;
  }
  if (readyRetryMs > 0) {
    retryAfter(readyRetryMs);
    crontabLog.debug('dispute.wait_queued_ready', { account: shortId(accountId), nowSec, readyAtSec, retryMs: readyRetryMs });
    return true;
  }
  setDisputeFinalizeQueued(pass, account, true);
  plan.shouldBroadcastQueuedDisputeFinalizations = true;
  return true;
};

export const processDisputeDeadlineHook = (
  env: EntityRuntimeContext,
  hook: DisputeDeadlineHook,
  { state }: EntityTransitionContext,
  context: CrontabExecutionContext,
  currentJBlock: number,
  plan: DueHookPlan,
): void => {
  const { accountId } = hook.data;
  const visible = state.accounts.get(accountId);
  if (visible?.status === 'dispute_preparing') {
    plan.disputePrepareCounterparties.set(accountId, 'auto-prepare-dispute-after-secret-ack-timeout');
    return;
  }
  if (!visible?.activeDispute) return;
  if (state.hubRebalanceConfig?.disputeAutoFinalizeMode === 'ignore') return;
  const retryAfter = (retryMs: number): void => retryDisputeDeadline(state, hook, retryMs);
  if (context.namedHooks?.has(hook.id) === false) {
    retryAfter(HELD_RETRY_MS);
    return;
  }
  const timeoutSec = Number(visible.activeDispute.disputeTimeout || 0);
  const nowMs = toUnixMs(Number(state.timestamp || 0));
  const nowSec = unixMsToUnixSFloor(nowMs);
  if (visible.activeDispute.observedOnChain !== true || timeoutSec <= 0) {
    retryAfter(5000);
    crontabLog.debug('dispute.wait_onchain_start', { account: shortId(accountId), retryMs: 5000 });
    return;
  }
  const pass: DeadlinePass = { env, state, context, plan, accountId, nowMs, nowSec, retryAfter };
  // One wake at T: a secret learnt meanwhile goes on chain by its own derived deadline.
  // If a peer rotated its board after DisputeStarted (current -> grace), queue the
  // missing counterDispute here before T rather than sleeping until T with no lock.
  if (
    nowSec < timeoutSec
    && !canSupersedeInitialBodyExitWithDirectFinalize(env, state, visible, accountId, nowSec)
  ) {
    tryQueueLateCounterDispute(pass, visible);
    retryAfter(timeoutSec * 1000 - nowMs);
    crontabLog.debug('dispute.wait_timeout', { account: shortId(accountId), nowSec, timeoutSec, currentJBlock });
    return;
  }
  const account = getEntityAccountForWrite(state.accounts, accountId);
  if (!account?.activeDispute) throw new Error(`DISPUTE_DEADLINE_WRITE_ACCOUNT_MISSING:${accountId}`);
  if (tryHandleQueuedDisputeFinalization(pass, account, account.activeDispute)) return;
  // An abort/drop may remove the draft while leaving this local latch.
  if (account.activeDispute.finalizeQueued) setDisputeFinalizeQueued(pass, account, false);
  if (plan.disputeFinalizeCounterparties.size > 0) {
    // Depository intentionally accepts one defensive finalization per batch.
    // Retain every additional same-tick deadline instead of creating one
    // unprocessable Entity output that would roll back the whole frame.
    retryAfter(1);
    crontabLog.debug('dispute.deferred_finalize_slot', { account: shortId(accountId), retryMs: 1 });
    return;
  }
  plan.disputeFinalizeCounterparties.add(accountId);
};
