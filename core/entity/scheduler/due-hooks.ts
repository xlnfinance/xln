import { automaticBroadcast } from '../tx/handlers/j-batch/automatic-broadcast';
import type { EntityOutput } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type {
  CrontabExecutionContext,
  EntityTransitionContext,
  ScheduledHook,
} from './types';
import { getEntityCertifiedJurisdictionHeight } from '../../jurisdiction/machine/history/height';
import { createStructuredLogger, shortHash, shortId } from '../../support/logger';
import { programPaymentTermination } from '../../books/pay/lifecycle';
import { awaitsOnChainReveal, type DerivedDeadline, type DerivedSecretAckTimeout } from './derived-deadlines';
import { J_BATCH_CONTRACT_LIMITS, batchAddRevealSecret, initJBatch } from '../../jurisdiction/machine/batch';
import { isFrozenForDispute } from '../../account/consensus/dispute/policy';
import { resolveUsableCounterpartyDisputeProof } from '../tx/handlers/dispute/start-hanko';
import { awaitsInboundSecretAck, isDisputeReadyPayment, isSecretAckPendingPayment } from '../../books/pay/views';
import { requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import { createDueHookPlan, type DueHookPlan } from './due-hook-types';
import { processDisputeDeadlineHook } from './dispute-deadline-hook';
import { processBoardHankoRefreshHook } from './board-hanko-refresh-hook';
import { settleOverdueLendingLoan } from '../../books/lend/lifecycle';
import { scheduleHook } from './hook-state';

const crontabLog = createStructuredLogger('entity.crontab');

// disputeStart halts the Runtime when the J batch already carries
// maxDisputeStarts, and every planned prepare starts in this one input. Many
// deadlines can fire in one tick; the ones that cannot fit re-arm and fire
// after the batch flushes.
const disputeStartsFull = (
  replica: EntityTransitionContext,
  plan: DueHookPlan,
  counterpartyEntityId: string,
): boolean => {
  if (plan.disputePrepareCounterparties.has(counterpartyEntityId)) return false;
  const queuedStarts = replica.state.jBatchState?.batch.disputeStarts.length ?? 0;
  return queuedStarts + plan.disputePrepareCounterparties.size >= J_BATCH_CONTRACT_LIMITS.maxDisputeStarts;
};

const SECRET_ACK_STALE_HANKO_RETRY_MS = 60_000;
const SECRET_ACK_DISPUTE_STARTS_FULL_RETRY_MS = 1_000;

const deferSecretAckRetry = (
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  account: Parameters<typeof awaitsOnChainReveal>[1],
  route: Parameters<typeof awaitsOnChainReveal>[2],
  hashlock: string,
  bookIntentSlot: NonNullable<CrontabExecutionContext['bookIntentSlot']>,
  plan: DueHookPlan,
  retryMs: number,
): void => {
  if (env.state.jReplicas.size > 0 && awaitsOnChainReveal(replica.state, account, route)) {
    batchAddRevealSecret(
      replica.state.jBatchState ??= initJBatch(),
      requireAccountClauseEvaluatorAddress(env.state, account.state),
      route.secret,
    );
    plan.shouldBroadcastQueuedDisputeFinalizations = true;
  }
  const pending = bookIntentSlot.getPaybookEntryForWrite(replica.state, hashlock);
  if (!pending) return;
  const quarantined = replica.state.jBatchState?.sentBatch?.terminalFailure !== undefined;
  const effectiveRetryMs = quarantined ? Math.max(retryMs, SECRET_ACK_STALE_HANKO_RETRY_MS) : retryMs;
  // Advance both fields (secretAckTriggerAt floors at secretAckStartedAt) and clamp below timelock.
  const rawNext = replica.state.timestamp + effectiveRetryMs;
  const lock = account.state.locks?.get(hashlock);
  const timelockMs = lock && lock.timelock > 0n ? Number(lock.timelock) : null;
  const nextTriggerAt = timelockMs !== null && Number.isSafeInteger(timelockMs) && replica.state.timestamp < timelockMs - 1_000
    ? Math.min(rawNext, timelockMs - 1_000)
    : rawNext;
  pending.secretAckStartedAt = nextTriggerAt;
  pending.secretAckDeadlineAt = nextTriggerAt;
};

const deferIfStalePeerHanko = (
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  account: Parameters<typeof awaitsOnChainReveal>[1],
  route: Parameters<typeof awaitsOnChainReveal>[2],
  counterpartyEntityId: string,
  hashlock: string,
  bookIntentSlot: NonNullable<CrontabExecutionContext['bookIntentSlot']>,
  plan: DueHookPlan,
): boolean => {
  const resolved = resolveUsableCounterpartyDisputeProof(
    replica.state,
    account,
    counterpartyEntityId,
    env,
  );
  if (resolved.usable) return false;
  deferSecretAckRetry(env, replica, account, route, hashlock, bookIntentSlot, plan, SECRET_ACK_STALE_HANKO_RETRY_MS);
  crontabLog.warn('htlc_secret_ack_timeout.stale_peer_hanko_deferred', {
    counterparty: shortId(counterpartyEntityId),
    hashlock: shortHash(hashlock),
    freshness: resolved.freshness,
  });
  return true;
};

const processSecretAckTimeout = (
  env: EntityRuntimeContext,
  hook: DerivedSecretAckTimeout,
  replica: EntityTransitionContext,
  context: CrontabExecutionContext,
  plan: DueHookPlan,
): void => {
  const { hashlock, counterpartyEntityId } = hook.data;
  const bookIntentSlot = context.bookIntentSlot;
  if (!bookIntentSlot) throw new Error('SCHEDULED_WAKE_BOOK_INTENT_SLOT_REQUIRED');
  const route = bookIntentSlot.getPaybookEntry(replica.state, hashlock);
  if (!route) return;
  const account = replica.state.accounts.get(counterpartyEntityId);
  if (isSecretAckPendingPayment(route) && account && isFrozenForDispute(account)) {
    if (!awaitsOnChainReveal(replica.state, account, route)) return;
    batchAddRevealSecret(
      replica.state.jBatchState ??= initJBatch(),
      requireAccountClauseEvaluatorAddress(env.state, account.state),
      route.secret,
    );
    plan.shouldBroadcastQueuedDisputeFinalizations = true;
    return;
  }
  if (!isDisputeReadyPayment(route, replica.state.timestamp, hook.triggerAt)) {
    if (awaitsInboundSecretAck(route)) {
      throw new Error(`HTLC_SECRET_ACK_ROUTE_INVALID:${hashlock}`);
    }
    return;
  }
  if (!account) return;
  if (bookIntentSlot.secretAcks?.deferTimeout(counterpartyEntityId, hashlock)) return;
  if (!account.state.locks?.has(hashlock)) {
    programPaymentTermination(replica.state, hashlock, bookIntentSlot);
    return;
  }
  if (deferIfStalePeerHanko(env, replica, account, route, counterpartyEntityId, hashlock, bookIntentSlot, plan)) return;
  if (disputeStartsFull(replica, plan, counterpartyEntityId)) {
    deferSecretAckRetry(
      env,
      replica,
      account,
      route,
      hashlock,
      bookIntentSlot,
      plan,
      SECRET_ACK_DISPUTE_STARTS_FULL_RETRY_MS,
    );
    plan.shouldBroadcastQueuedDisputeFinalizations = true;
    crontabLog.warn('htlc_secret_ack_timeout.deferred', {
      counterparty: shortId(counterpartyEntityId),
      hashlock: shortHash(hashlock),
    });
    return;
  }
  plan.disputePrepareCounterparties.set(
    counterpartyEntityId,
    'auto-prepare-dispute-after-secret-ack-timeout',
  );
  crontabLog.warn('htlc_secret_ack_timeout', {
    counterparty: shortId(counterpartyEntityId),
    hashlock: shortHash(hashlock),
  });
};

const processDueHook = (
  env: EntityRuntimeContext,
  hook: ScheduledHook | DerivedDeadline,
  replica: EntityTransitionContext,
  context: CrontabExecutionContext,
  plan: DueHookPlan,
  firstValidator: string,
  currentJBlock: number,
): void => {
  crontabLog.debug('hook.fired', { type: hook.type, id: shortHash(hook.id) });
  switch (hook.type) {
    case 'htlc_timeout': {
      const account = replica.state.accounts.get(hook.data.accountId);
      if (account?.state.locks?.has(hook.data.lockId)) {
        plan.htlcTimeoutLocks.push(hook.data);
      }
      return;
    }
    case 'dispute_deadline':
      processDisputeDeadlineHook(env, hook, replica, context, currentJBlock, plan);
      return;
    case 'htlc_secret_ack_timeout':
      processSecretAckTimeout(env, hook, replica, context, plan);
      return;
    case 'lending_renewal':
      // Wake the Entity; post-book servicing owns Account rate admission, after withdrawals.
      return;
    case 'lending_overdue': {
      const accountTxs = context.accountTxs;
      if (!accountTxs) throw new Error('SCHEDULED_WAKE_ACCOUNT_TX_SINK_REQUIRED');
      settleOverdueLendingLoan(replica.state, hook.data.loanId, accountTxs);
      return;
    }
    case 'settlement_window':
    case 'watchdog':
      crontabLog.debug('hook.unimplemented', { type: hook.type });
      return;
    case 'hub_rebalance_kick': {
      const task = replica.state.crontabState?.tasks?.get('hubRebalance');
      if (task) {
        task.lastRun = 0;
        crontabLog.debug('hub_rebalance.kick');
      }
      return;
    }
    case 'board_hanko_refresh':
      processBoardHankoRefreshHook(env, hook, replica, context, plan);
      return;
    case 'counterparty_board_hanko_refresh_deadline': {
      const account = replica.state.accounts.get(hook.data.accountId);
      if (!account || Number(account.currentHeight) < 1) return;
      const boardHankoRefresh = account.counterpartyBoardHankoRefresh;
      const currentFrameHash = String(account.currentFrame.stateHash || '').toLowerCase();
      const hasCurrentBoardHankoRefresh = Boolean(
        boardHankoRefresh
        && boardHankoRefresh.boardEpoch >= hook.data.boardEpoch
        && boardHankoRefresh.frameHeight === Number(account.currentHeight)
        && boardHankoRefresh.frameHash.toLowerCase() === currentFrameHash,
      );
      if (hasCurrentBoardHankoRefresh || account.activeDispute || account.disputePrepare) return;
      if (disputeStartsFull(replica, plan, hook.data.accountId)) {
        // One-shot hooks are removed before they fire; re-arm this one.
        const crontabState = replica.state.crontabState;
        if (!crontabState) throw new Error('COUNTERPARTY_BOARD_HANKO_REFRESH_CRONTAB_MISSING');
        const quarantined = replica.state.jBatchState?.sentBatch?.terminalFailure !== undefined;
        const retryMs = quarantined ? SECRET_ACK_STALE_HANKO_RETRY_MS : SECRET_ACK_DISPUTE_STARTS_FULL_RETRY_MS;
        scheduleHook(crontabState, { ...hook, triggerAt: replica.state.timestamp + retryMs });
        plan.shouldBroadcastQueuedDisputeFinalizations = true;
        crontabLog.warn('counterparty_board_hanko_refresh_deadline.deferred', {
          counterparty: shortId(hook.data.accountId),
        });
        return;
      }
      plan.disputePrepareCounterparties.set(
        hook.data.accountId,
        'counterparty-board-hanko-refresh-deadline-expired',
      );
      crontabLog.warn('counterparty_board_hanko_refresh_deadline.expired', {
        counterparty: shortId(hook.data.accountId),
        boardEpoch: hook.data.boardEpoch,
      });
      return;
    }
    case 'cross_j_orderbook_sweep':
      plan.outputs.push({
        entityId: replica.entityId,
        signerId: firstValidator,
        entityTxs: [{
          type: 'orderbookSweepCrossJurisdiction',
          data: { orderId: hook.data.orderId },
        }],
      });
      return;
  }
};

const appendBatchedHookOutputs = (
  replica: EntityTransitionContext,
  plan: DueHookPlan,
  firstValidator: string,
): void => {
  if (plan.htlcTimeoutLocks.length > 0) {
    plan.outputs.push({
      entityId: replica.entityId,
      signerId: firstValidator,
      entityTxs: [{
        type: 'processHtlcTimeouts',
        data: { expiredLocks: plan.htlcTimeoutLocks },
      }],
    });
    crontabLog.debug('htlc_timeout.queued', {
      locks: plan.htlcTimeoutLocks.length,
    });
  }
  if (plan.disputePrepareCounterparties.size > 0) {
    plan.outputs.push({
      entityId: replica.entityId,
      signerId: firstValidator,
      entityTxs: [
        ...[...plan.disputePrepareCounterparties].map(([counterpartyEntityId, description]) => ({
          type: 'prepareDispute' as const,
          data: {
            counterpartyEntityId,
            description,
          },
        })),
        automaticBroadcast(),
      ],
    });
    crontabLog.debug('dispute_prepare.queued', {
      accounts: plan.disputePrepareCounterparties.size,
    });
  }
  if (plan.disputeFinalizeCounterparties.size > 0) {
    plan.outputs.push({
      entityId: replica.entityId,
      signerId: firstValidator,
      entityTxs: [
        ...[...plan.disputeFinalizeCounterparties].map(counterpartyEntityId => ({
          type: 'disputeFinalize' as const,
          data: {
            counterpartyEntityId,
            description: 'auto-finalize-after-timeout',
          },
        })),
        automaticBroadcast(),
      ],
    });
    crontabLog.debug('dispute_finalize.queued', {
      accounts: plan.disputeFinalizeCounterparties.size,
    });
    return;
  }
  if (plan.shouldBroadcastQueuedDisputeFinalizations) {
    plan.outputs.push({
      entityId: replica.entityId,
      signerId: firstValidator,
      entityTxs: [automaticBroadcast()],
    });
    crontabLog.debug('j_broadcast.queued_for_drafted_finalize');
  }
};

export const processDueHooks = (
  env: EntityRuntimeContext,
  hooks: ReadonlyArray<ScheduledHook | DerivedDeadline>,
  replica: EntityTransitionContext,
  context: CrontabExecutionContext,
): EntityOutput[] => {
  const firstValidator = replica.state.config.validators?.[0];
  if (!firstValidator) return [];
  const plan = createDueHookPlan();
  const currentJBlock = getEntityCertifiedJurisdictionHeight(replica.state);
  for (const hook of hooks) {
    processDueHook(
      env,
      hook,
      replica,
      context,
      plan,
      firstValidator,
      currentJBlock,
    );
  }
  appendBatchedHookOutputs(replica, plan, firstValidator);
  return plan.outputs;
};
