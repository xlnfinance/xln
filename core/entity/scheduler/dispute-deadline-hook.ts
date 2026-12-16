import type {
  CrontabExecutionContext,
  EntityTransitionContext,
  ScheduledHook,
} from './types';
import { createStructuredLogger, shortId } from '../../support/logger';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { scheduleHook } from './hook-state';
import type { DueHookPlan } from './due-hook-types';
import {
  MAX_SAFE_UNIX_MS,
  toUnixMs,
  toUnixS,
  unixMsToUnixSFloor,
  unixSToUnixMsClamped,
} from '../../protocol/units';
import { resolveHtlcTimingProfile } from '../../config/constants';
import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import {
  batchAddRevealSecret,
  initJBatch,
} from '../../jurisdiction/machine/batch';
import { collectKnownDisputeSecretsForState } from '../dispute-arguments';
import { proofBodyPullDeadline } from '../tx/handlers/dispute/start-admission';
import { selectFinalProof } from '../tx/handlers/dispute/finalize-proof';
import type { EntityRuntimeContext } from '../runtime-context';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';
import type { AccountReplica } from '../../types/account';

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
  const recovered = (replica.state.jBatchState?.recoveryBatches ?? [])
    .flatMap(batch => batch.disputeFinalizations);
  const matchingDraft = draft.filter(
    entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm,
  );
  const matchingRecovered = recovered.filter(
    entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm,
  );
  const draftHasFinalize = matchingDraft.length > 0;
  const sentHasFinalize = sent.some(
    entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm,
  );
  const recoveryHasFinalize = matchingRecovered.length > 0;
  const readyCandidates = [...matchingDraft, ...matchingRecovered].map((entry) => {
    const readyAt = Number(entry?.submitNotBeforeTimestamp ?? 0);
    return readyAt > 0 ? readyAt : 0;
  });
  const queuedReadyAtSec = readyCandidates.length === 0 ? undefined : Math.min(...readyCandidates);
  return { draftHasFinalize, sentHasFinalize, recoveryHasFinalize, queuedReadyAtSec };
};

/**
 * Reveal each secret on chain once. A batch in flight does not hold it back: the draft goes out right after it.
 * Without the on-chain mark every recheck paid for one more transaction until the dispute ended.
 */
const queueKnownDisputeSecretsForEarlyReveal = (
  replica: EntityTransitionContext,
  clauseEvaluator: string,
  knownSecrets: readonly string[],
  plan: DueHookPlan,
): void => {
  const jBatchState = (replica.state.jBatchState ??= initJBatch());
  const inFlight = new Set(jBatchState.sentBatch?.batch.revealSecrets.map(entry => entry.secret.toLowerCase()));
  for (const secret of knownSecrets) {
    if (inFlight.has(secret.toLowerCase())) continue;
    if (replica.state.paybook.entries.get(hashHtlcSecret(secret))?.revealedOnChain) continue;
    batchAddRevealSecret(jBatchState, clauseEvaluator, secret);
    plan.shouldBroadcastQueuedDisputeFinalizations = true;
  }
};

const evaluatePreTimeoutDisputeAction = (
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  visible: AccountReplica,
  accountId: string,
  weAreStarter: boolean,
  timeoutSec: number,
  plan: DueHookPlan,
): boolean => {
  const activeDispute = visible.activeDispute;
  if (
    timeoutSec <= 0
    || !activeDispute
    || activeDispute.selectedCounterNonce !== undefined
    || env.state.jReplicas.size === 0
  ) {
    return false;
  }
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, visible.state);
  const knownSecrets = collectKnownDisputeSecretsForState(visible, replica.state, accountId);
  const selection = selectFinalProof(replica.state, replica.state, visible, accountId, env);
  const hasPulls = Boolean(activeDispute.crossJurisdictionRecovery)
    || (selection ? proofBodyPullDeadline(selection.finalProofbody, clauseEvaluator) !== undefined : false);
  // Authority: the non-starter entity. When the starter opened with our latest
  // clause-free proposal (2h-1) and our ACK (2h) has the exact same proofbodyHash
  // and no active transformers or HTLC secrets, settling at disputeTimeout gives
  // the identical outcome while preventing immediate L1 gas-griefing.
  const counterProofChangesState = Boolean(
    selection?.shouldUseCounterProof
    && (
      selection.finalProofbodyHash.toLowerCase() !== activeDispute.initialProofbodyHash.toLowerCase()
      || selection.finalProofbody.transformers.length > 0
    ),
  );
  if (!weAreStarter && !hasPulls && (counterProofChangesState || knownSecrets.length > 0)) {
    return true;
  }
  if (knownSecrets.length > 0) {
    queueKnownDisputeSecretsForEarlyReveal(replica, clauseEvaluator, knownSecrets, plan);
  }
  return false;
};

const shouldDeferBeforeDisputeTimeout = (
  env: EntityRuntimeContext,
  hook: ScheduledHook & { type: 'dispute_deadline' },
  replica: EntityTransitionContext,
  visible: AccountReplica,
  accountId: string,
  weAreStarter: boolean,
  nowSec: number,
  timeoutSec: number,
  currentJBlock: number,
  plan: DueHookPlan,
): boolean => {
  if (timeoutSec > 0 && nowSec >= timeoutSec) return false;
  if (evaluatePreTimeoutDisputeAction(env, replica, visible, accountId, weAreStarter, timeoutSec, plan)) {
    return false;
  }
  const recovery = visible.activeDispute?.crossJurisdictionRecovery;
  const missingRecoveryResults = recovery
    ? recovery.requiredPullIds.filter((pullId) => !Object.hasOwn(recovery.resultsByPullId, pullId)).length
    : 0;
  // Every recheck writes an Entity frame for the whole dispute window, yet only a secret learnt meanwhile
  // needs one. A twentieth of the enforcement reserve keeps its reveal in time.
  const recheckMs = resolveHtlcTimingProfile(replica.state.config.jurisdiction?.chainId).enforcementReserveMs / 20;
  const retryMs = timeoutSec > 0 ? Math.min(recheckMs, timeoutSec * 1000 - Number(replica.state.timestamp)) : recheckMs;
  retryDisputeDeadline(replica, hook, retryMs);
  crontabLog.debug('dispute.retry_until_timeout', {
    account: shortId(accountId),
    nowSec,
    timeoutSec,
    currentJBlock,
    weAreStarter,
    missingRecoveryResults,
    retryMs,
  });
  return true;
};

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
  const { draftHasFinalize, sentHasFinalize, recoveryHasFinalize, queuedReadyAtSec } =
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
    retryDisputeDeadline(replica, hook, 1000);
    crontabLog.debug('dispute.deferred_sent_batch', {
      account: shortId(accountId),
      retryMs: 1000,
    });
    return true;
  }
  if (!draftHasFinalize && !recoveryHasFinalize) return false;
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
  const weAreLeft = visible.state.leftEntity === replica.state.entityId;
  const weAreStarter = weAreLeft === visible.activeDispute.startedByLeft;
  const timeoutSec = Number(visible.activeDispute.disputeTimeout || 0);
  const nowMs = toUnixMs(Number(replica.state.timestamp || 0));
  const nowSec = unixMsToUnixSFloor(nowMs);
  if (visible.activeDispute.observedOnChain !== true) {
    retryDisputeDeadline(replica, hook, 5000);
    crontabLog.debug('dispute.wait_onchain_start', {
      account: shortId(accountId),
      retryMs: 5000,
    });
    return;
  }
  // Wait for the on-chain challenge end unless an immediate non-starter close
  // or urgent HTLC secret reveal applies; sibling fanout has no extra margin.
  if (
    shouldDeferBeforeDisputeTimeout(
      env,
      hook,
      replica,
      visible,
      accountId,
      weAreStarter,
      nowSec,
      timeoutSec,
      currentJBlock,
      plan,
    )
  ) {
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
