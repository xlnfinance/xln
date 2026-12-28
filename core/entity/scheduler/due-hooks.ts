import { automaticBroadcast } from '../tx/handlers/j-batch/automatic-broadcast';
import type { AccountReplica } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import type { BookIntentSlotWriter } from '../books/book-intents';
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
import {
  awaitsInboundSecretAck,
  isDisputeReadyPayment,
  isSecretAckPendingPayment,
  type SecretAckPendingPayment,
} from '../../books/pay/views';
import { requireAccountClauseEvaluatorAddress } from '../../account/consensus/helpers';
import { createDueHookPlan, type DueHookPlan } from './due-hook-types';
import { processDisputeDeadlineHook } from './dispute-deadline-hook';
import { processBoardHankoRefreshHook } from './board-hanko-refresh-hook';
import { settleOverdueLendingLoan } from '../../books/lend/lifecycle';
import { scheduleHook } from './hook-state';

const crontabLog = createStructuredLogger('entity.crontab');

/** One drain of the due hooks: what every handler reads, and the plan that they fill together. */
type DueHookPass = Readonly<{
  env: EntityRuntimeContext;
  replica: EntityTransitionContext;
  context: CrontabExecutionContext;
  plan: DueHookPlan;
}>;

type SecretAckPayment = Readonly<{ account: AccountReplica; route: SecretAckPendingPayment }>;

// disputeStart halts the Runtime when the J batch already carries
// maxDisputeStarts, and every planned prepare starts in this one input. Many
// deadlines can fire in one tick; the ones that cannot fit re-arm and fire
// after the batch flushes.
const disputeStartsFull = ({ replica, plan }: DueHookPass, counterpartyEntityId: string): boolean => {
  if (plan.disputePrepareCounterparties.has(counterpartyEntityId)) return false;
  const queuedStarts = replica.state.jBatchState?.batch.disputeStarts.length ?? 0;
  return queuedStarts + plan.disputePrepareCounterparties.size >= J_BATCH_CONTRACT_LIMITS.maxDisputeStarts;
};

const BLOCKED_RETRY_MS = 60_000;
const DISPUTE_STARTS_FULL_RETRY_MS = 1_000;

/** A batch that failed for good waits for an operator, so nothing behind it needs a look every second. */
const retryAfterFullStarts = ({ replica }: DueHookPass): number =>
  replica.state.jBatchState?.sentBatch?.terminalFailure !== undefined ? BLOCKED_RETRY_MS : DISPUTE_STARTS_FULL_RETRY_MS;

const queueSecretReveal = ({ env, replica, plan }: DueHookPass, { account, route }: SecretAckPayment): void => {
  batchAddRevealSecret(
    replica.state.jBatchState ??= initJBatch(),
    requireAccountClauseEvaluatorAddress(env.state, account.state),
    route.secret,
  );
  plan.shouldBroadcastQueuedDisputeFinalizations = true;
};

const deferSecretAckRetry = (
  pass: DueHookPass,
  payment: SecretAckPayment,
  bookIntentSlot: BookIntentSlotWriter,
  retryMs: number,
): void => {
  const { env, replica: { state } } = pass;
  const { account, route } = payment;
  if (env.state.jReplicas.size > 0 && awaitsOnChainReveal(state, account, route)) queueSecretReveal(pass, payment);
  const pending = bookIntentSlot.getPaybookEntryForWrite(state, route.hashlock);
  if (!pending) return;
  // Advance both fields (secretAckTriggerAt floors at secretAckStartedAt) and clamp below timelock.
  const retryAt = state.timestamp + retryMs;
  const lastMoment = Number(account.state.locks.get(route.hashlock)?.timelock ?? 0n) - 1_000;
  const nextTriggerAt = Number.isSafeInteger(lastMoment) && state.timestamp < lastMoment
    ? Math.min(retryAt, lastMoment)
    : retryAt;
  pending.secretAckStartedAt = nextTriggerAt;
  pending.secretAckDeadlineAt = nextTriggerAt;
};

const processSecretAckTimeout = (pass: DueHookPass, hook: DerivedSecretAckTimeout): void => {
  const { env, replica: { state }, context: { bookIntentSlot }, plan } = pass;
  const { hashlock, counterpartyEntityId } = hook.data;
  if (!bookIntentSlot) throw new Error('SCHEDULED_WAKE_BOOK_INTENT_SLOT_REQUIRED');
  const route = bookIntentSlot.getPaybookEntry(state, hashlock);
  if (!route) return;
  const account = state.accounts.get(counterpartyEntityId);
  if (isSecretAckPendingPayment(route) && account && isFrozenForDispute(account)) {
    if (awaitsOnChainReveal(state, account, route)) queueSecretReveal(pass, { account, route });
    return;
  }
  if (!isDisputeReadyPayment(route, state.timestamp, hook.triggerAt)) {
    if (awaitsInboundSecretAck(route)) {
      throw new Error(`HTLC_SECRET_ACK_ROUTE_INVALID:${hashlock}`);
    }
    return;
  }
  if (!account) return;
  if (bookIntentSlot.secretAcks?.deferTimeout(counterpartyEntityId, hashlock)) return;
  if (!account.state.locks.has(hashlock)) {
    programPaymentTermination(state, hashlock, bookIntentSlot);
    return;
  }
  const names = { counterparty: shortId(counterpartyEntityId), hashlock: shortHash(hashlock) };
  const peerProof = resolveUsableCounterpartyDisputeProof(state, account, counterpartyEntityId, env);
  if (!peerProof.usable) {
    deferSecretAckRetry(pass, { account, route }, bookIntentSlot, BLOCKED_RETRY_MS);
    crontabLog.warn('htlc_secret_ack_timeout.stale_peer_hanko_deferred', { ...names, freshness: peerProof.freshness });
    return;
  }
  if (disputeStartsFull(pass, counterpartyEntityId)) {
    deferSecretAckRetry(pass, { account, route }, bookIntentSlot, retryAfterFullStarts(pass));
    plan.shouldBroadcastQueuedDisputeFinalizations = true;
    crontabLog.warn('htlc_secret_ack_timeout.deferred', names);
    return;
  }
  plan.disputePrepareCounterparties.set(
    counterpartyEntityId,
    'auto-prepare-dispute-after-secret-ack-timeout',
  );
  crontabLog.warn('htlc_secret_ack_timeout', names);
};

const processCounterpartyRefreshDeadline = (
  pass: DueHookPass,
  hook: Extract<ScheduledHook, { type: 'counterparty_board_hanko_refresh_deadline' }>,
): void => {
  const { replica: { state }, plan } = pass;
  const { accountId, boardEpoch } = hook.data;
  const account = state.accounts.get(accountId);
  if (!account || Number(account.currentHeight) < 1) return;
  const refresh = account.counterpartyBoardHankoRefresh;
  if (
    refresh
    && refresh.boardEpoch >= boardEpoch
    && refresh.frameHeight === Number(account.currentHeight)
    && refresh.frameHash.toLowerCase() === String(account.currentFrame.stateHash || '').toLowerCase()
  ) return;
  if (account.activeDispute || account.disputePrepare) return;
  if (disputeStartsFull(pass, accountId)) {
    // One-shot hooks are removed before they fire; re-arm this one.
    if (!state.crontabState) throw new Error('COUNTERPARTY_BOARD_HANKO_REFRESH_CRONTAB_MISSING');
    scheduleHook(state.crontabState, { ...hook, triggerAt: state.timestamp + retryAfterFullStarts(pass) });
    plan.shouldBroadcastQueuedDisputeFinalizations = true;
    crontabLog.warn('counterparty_board_hanko_refresh_deadline.deferred', { counterparty: shortId(accountId) });
    return;
  }
  plan.disputePrepareCounterparties.set(accountId, 'counterparty-board-hanko-refresh-deadline-expired');
  crontabLog.warn('counterparty_board_hanko_refresh_deadline.expired', { counterparty: shortId(accountId), boardEpoch });
};

const processDueHook = (
  pass: DueHookPass,
  hook: ScheduledHook | DerivedDeadline,
  queueOutput: (entityTxs: EntityTx[]) => void,
  currentJBlock: number,
): void => {
  const { env, replica, context, plan } = pass;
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
      processSecretAckTimeout(pass, hook);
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
    case 'counterparty_board_hanko_refresh_deadline':
      processCounterpartyRefreshDeadline(pass, hook);
      return;
    case 'cross_j_orderbook_sweep':
      queueOutput([{ type: 'orderbookSweepCrossJurisdiction', data: { orderId: hook.data.orderId } }]);
      return;
  }
};

const appendBatchedHookOutputs = (plan: DueHookPlan, queueOutput: (entityTxs: EntityTx[]) => void): void => {
  if (plan.htlcTimeoutLocks.length > 0) {
    queueOutput([{ type: 'processHtlcTimeouts', data: { expiredLocks: plan.htlcTimeoutLocks } }]);
    crontabLog.debug('htlc_timeout.queued', { locks: plan.htlcTimeoutLocks.length });
  }
  if (plan.disputePrepareCounterparties.size > 0) {
    queueOutput([
      ...[...plan.disputePrepareCounterparties].map(([counterpartyEntityId, description]) => ({
        type: 'prepareDispute' as const,
        data: { counterpartyEntityId, description },
      })),
      automaticBroadcast(),
    ]);
    crontabLog.debug('dispute_prepare.queued', { accounts: plan.disputePrepareCounterparties.size });
  }
  if (plan.disputeFinalizeCounterparties.size > 0) {
    queueOutput([
      ...[...plan.disputeFinalizeCounterparties].map(counterpartyEntityId => ({
        type: 'disputeFinalize' as const,
        data: { counterpartyEntityId, description: 'auto-finalize-after-timeout' },
      })),
      automaticBroadcast(),
    ]);
    crontabLog.debug('dispute_finalize.queued', { accounts: plan.disputeFinalizeCounterparties.size });
  } else if (plan.shouldBroadcastQueuedDisputeFinalizations) {
    queueOutput([automaticBroadcast()]);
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
  const queueOutput = (entityTxs: EntityTx[]): void => {
    plan.outputs.push({ entityId: replica.entityId, signerId: firstValidator, entityTxs });
  };
  const currentJBlock = getEntityCertifiedJurisdictionHeight(replica.state);
  for (const hook of hooks) processDueHook({ env, replica, context, plan }, hook, queueOutput, currentJBlock);
  appendBatchedHookOutputs(plan, queueOutput);
  return plan.outputs;
};
