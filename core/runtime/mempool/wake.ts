import type { EntityReplica } from '../../entity/types';
import { isEntityActiveLeader } from '../../entity/consensus/leader';
import type { RuntimeReplica, RoutedEntityInput, RuntimeInput, RuntimeTx } from '../types';
import type { JInput } from '../../jurisdiction/machine/input';
import {
  createDueScheduledWakeInputs,
  getNextScheduledWakeTimestamp,
} from './scheduled-wake';
import {
  collectDueJSubmitRuntimeTxs,
  getNextJSubmitRetryTimestamp,
} from '../j-submit/j-submit-scheduler';
import {
  collectDueEntityRegistryActionRuntimeTxs,
  getNextEntityRegistryActionRetryTimestamp,
} from '../registration/entity-registry-action-submit-scheduler';
import { getNextGovernanceSubmitTimestamp } from '../registration/governance-submit-state';
import { getNextJurisdictionImportRetryAt } from '../j-submit/jurisdiction-import';

export type RuntimeWakeDeps = {
  requireRuntimeMempool(env: RuntimeReplica): RuntimeInput;
  enqueueRuntimeInputs(
    env: RuntimeReplica,
    inputs?: RoutedEntityInput[],
    runtimeTxs?: RuntimeTx[],
    jInputs?: JInput[],
    explicitTimestamp?: number,
  ): void;
  getRuntimeNowMs(env: RuntimeReplica): number;
};

/**
 * True when an entity has periodic/security work that actually needs wakeups.
 * Generic bilateral work does not create wall-clock wakeups. Hooks, chain
 * submissions and governance have their own explicit deadlines.
 */
export const hasDueEntityHooksWithDeps = (env: RuntimeReplica, deps: RuntimeWakeDeps): boolean => {
  const dueAt = getNextScheduledWakeTimestamp(env);
  const jDueAt = getNextJSubmitRetryTimestamp(env);
  const actionDueAt = getNextEntityRegistryActionRetryTimestamp(env);
  const governanceDueAt = getNextGovernanceSubmitTimestamp(env);
  const now = deps.getRuntimeNowMs(env);
  return (dueAt !== null && dueAt <= now) ||
    (jDueAt !== null && jDueAt <= now) ||
    (actionDueAt !== null && actionDueAt <= now) ||
    (governanceDueAt !== null && governanceDueAt <= now);
};

/**
 * Active payment-hold wake deadline for a leader replica whose queued payments
 * are all waiting for `MAX_PENDING_FRAME_DEFERRAL_MS`. Invalidated as soon as
 * height, mempool length, or proposal/lock state changes.
 */
export const activePaymentHoldRetryAt = (replica: EntityReplica): number | null => {
  const hold = replica.paymentHoldWake;
  if (
    !hold
    || replica.memberSync
    || !isEntityActiveLeader(replica)
    || replica.proposal
    || replica.lockedFrame
    || replica.mempool.length === 0
    || hold.entityHeight !== replica.state.height
    || hold.mempoolLength !== replica.mempool.length
  ) {
    return null;
  }
  return hold.retryAt;
};

export const getNextWallClockWakeTimestamp = (env: RuntimeReplica): number | null => {
  const due = [
    getNextScheduledWakeTimestamp(env),
    getNextJSubmitRetryTimestamp(env),
    getNextEntityRegistryActionRetryTimestamp(env),
    getNextGovernanceSubmitTimestamp(env),
    getNextJurisdictionImportRetryAt(env),
  ]
    .filter((value): value is number => value !== null);
  for (const replica of env.state.eReplicas.values()) {
    const holdRetryAt = activePaymentHoldRetryAt(replica);
    if (holdRetryAt !== null) due.push(holdRetryAt);
  }
  return due.length > 0 ? Math.min(...due) : null;
};

/**
 * Generate explicit scheduler transactions for due hooks/tasks. The marker is
 * replayed inside the signed entity frame, so proposer and validators execute
 * the same crontab transition.
 */
export const generateHookPingsWithDeps = (
  env: RuntimeReplica,
  deps: RuntimeWakeDeps,
  nowMs = deps.getRuntimeNowMs(env),
  queuedAt = env.state.timestamp ?? 0,
): void => {
  deps.requireRuntimeMempool(env);
  const pings: RoutedEntityInput[] = createDueScheduledWakeInputs(env, nowMs);
  const jRetries = collectDueJSubmitRuntimeTxs(env, nowMs);
  const actionRetries = collectDueEntityRegistryActionRuntimeTxs(env, nowMs);
  if (pings.length > 0) {
    deps.enqueueRuntimeInputs(env, pings, undefined, undefined, queuedAt);
  }
  if (jRetries.length > 0) {
    deps.enqueueRuntimeInputs(env, undefined, jRetries, undefined, queuedAt);
  }
  if (actionRetries.length > 0) {
    deps.enqueueRuntimeInputs(env, undefined, actionRetries, undefined, queuedAt);
  }
};
