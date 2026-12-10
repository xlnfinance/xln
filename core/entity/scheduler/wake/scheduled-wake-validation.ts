import { compareStableText, safeStringify } from '../../../protocol/serialization';
import type { EntityState } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { getEntityLeaderState } from '../../consensus/leader';

export type ScheduledWakeTx = Extract<EntityTx, { type: 'scheduledWake' }>;
export type ScheduledWakeJob = ScheduledWakeTx['data']['jobs'][number];
export const MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS = 1_000;

const EXPECTED_WAKE_JOB_KEYS = 'dueAt,id,kind';

const isValidWakeJob = (job: unknown, stateTimestamp: number): job is ScheduledWakeJob => {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  if (Object.keys(job).sort().join(',') !== EXPECTED_WAKE_JOB_KEYS) return false;
  const candidate = job as Record<string, unknown>;
  return (
    (candidate['kind'] === 'hook' || candidate['kind'] === 'task') &&
    typeof candidate['id'] === 'string' &&
    candidate['id'].length > 0 &&
    candidate['id'].length <= 256 &&
    typeof candidate['dueAt'] === 'number' &&
    Number.isSafeInteger(candidate['dueAt']) &&
    candidate['dueAt'] >= 0 &&
    candidate['dueAt'] <= stateTimestamp
  );
};

/**
 * Scheduled wakes enter through Runtime, but Entity consensus must validate
 * their signed payload from EntityState alone. Keeping this check in Entity
 * prevents the inner machine from depending on its Runtime orchestrator.
 */
export const assertScheduledWakeMatchesState = (
  state: EntityState,
  tx: ScheduledWakeTx,
): void => {
  const proposerSignerId = getEntityLeaderState(state).activeValidatorId;
  const txData = tx && typeof tx === 'object' ? tx.data : undefined;
  const txProposer = txData && typeof txData === 'object' ? txData.proposerSignerId : undefined;
  if (
    !proposerSignerId ||
    typeof txProposer !== 'string' ||
    proposerSignerId.toLowerCase() !== txProposer.toLowerCase()
  ) {
    throw new Error('SCHEDULED_WAKE_PROPOSER_MISMATCH');
  }
  if (
    !Number.isSafeInteger(state.timestamp) ||
    state.timestamp < 0 ||
    txData.version !== 1 ||
    !Number.isSafeInteger(txData.dueAt) ||
    txData.dueAt < 0 ||
    txData.dueAt > state.timestamp ||
    !Array.isArray(txData.jobs) ||
    txData.jobs.length === 0 ||
    txData.jobs.length > MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS
  ) {
    throw new Error('SCHEDULED_WAKE_INVALID_PAYLOAD');
  }
  for (let i = 0; i < txData.jobs.length; i += 1) {
    if (!(i in txData.jobs) || !isValidWakeJob(txData.jobs[i], state.timestamp)) {
      throw new Error(`SCHEDULED_WAKE_INVALID_PAYLOAD: jobs=${safeStringify(txData.jobs)}`);
    }
  }
  const actual = [...txData.jobs].sort((left, right) =>
    left.dueAt - right.dueAt ||
    compareStableText(left.kind, right.kind) ||
    compareStableText(left.id, right.id));
  const actualKeys = actual.map(job => safeStringify(job));
  const actualIsCanonical = safeStringify(actual) === safeStringify(txData.jobs);
  const actualIsUnique = new Set(actualKeys).size === actualKeys.length;
  if (
    actual[0]!.dueAt !== txData.dueAt ||
    !actualIsCanonical ||
    !actualIsUnique
  ) {
    throw new Error(`SCHEDULED_WAKE_INVALID_PAYLOAD: jobs=${safeStringify(txData.jobs)}`);
  }
};

/**
 * A wake is frame metadata, not an ordinary user command. It must be the
 * unique first transaction so every validator runs scheduled work against the
 * same pre-command EntityState.
 */
export const getScheduledWakeFrameOrderError = (entityTxs: readonly EntityTx[]): string | null => {
  if (!Array.isArray(entityTxs)) {
    return 'SCHEDULED_WAKE_FRAME_ORDER_INVALID: malformed_tx_list';
  }
  const wakeIndexes: number[] = [];
  for (let index = 0; index < entityTxs.length; index += 1) {
    if (!(index in entityTxs)) {
      return `SCHEDULED_WAKE_FRAME_ORDER_INVALID: sparse_index=${index}`;
    }
    const tx = entityTxs[index];
    if (!tx || typeof tx !== 'object') {
      return `SCHEDULED_WAKE_FRAME_ORDER_INVALID: invalid_tx_at=${index}`;
    }
    if (tx.type === 'scheduledWake') {
      wakeIndexes.push(index);
    }
  }
  return wakeIndexes.length === 0 || (wakeIndexes.length === 1 && wakeIndexes[0] === 0)
    ? null
    : `SCHEDULED_WAKE_FRAME_ORDER_INVALID: indexes=${wakeIndexes.join(',')}`;
};
