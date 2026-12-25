import { compareStableText, safeStringify } from '../../../protocol/serialization';
import type { EntityState } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { getEntityLeaderState } from '../../consensus/leader';

export type ScheduledWakeTx = Extract<EntityTx, { type: 'scheduledWake' }>;
export type ScheduledWakeJob = ScheduledWakeTx['data']['jobs'][number];
export const MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS = 1_000;
/**
 * The Entity cannot read a chain, so the signed wake says which disputes may end now: those whose hook it names by its
 * own id. The Runtime of the leader puts this behind the id of an end that would pay this Entity too little
 * (runtime/registration/reveal-carrier.ts). A hook that is not named fires again later and does nothing else, so an end
 * that found no room in the list waits too.
 */
export const HELD_JOB_SUFFIX = ':awaits-own-reveal';
export const HELD_RETRY_MS = 30_000;
/** A job id is a fixed prefix before a protocol id, and a protocol id may take 256 characters. */
const MAX_SCHEDULED_WAKE_JOB_ID_LENGTH = 512;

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
  if (!proposerSignerId || proposerSignerId.toLowerCase() !== tx.data.proposerSignerId.toLowerCase()) {
    throw new Error('SCHEDULED_WAKE_PROPOSER_MISMATCH');
  }
  if (
    tx.data.version !== 1 ||
    !Number.isSafeInteger(tx.data.dueAt) ||
    tx.data.dueAt < 0 ||
    tx.data.dueAt > state.timestamp ||
    !Array.isArray(tx.data.jobs) ||
    tx.data.jobs.length === 0 ||
    tx.data.jobs.length > MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS
  ) {
    throw new Error('SCHEDULED_WAKE_INVALID_PAYLOAD');
  }
  const actual = [...tx.data.jobs].sort((left, right) =>
    left.dueAt - right.dueAt ||
    compareStableText(left.kind, right.kind) ||
    compareStableText(left.id, right.id));
  const actualKeys = actual.map(job => safeStringify(job));
  const actualIsCanonical = safeStringify(actual) === safeStringify(tx.data.jobs);
  const actualIsUnique = new Set(actualKeys).size === actualKeys.length;
  const actualIsStructurallyValid = actual.every(job =>
    (job.kind === 'hook' || job.kind === 'task') &&
    typeof job.id === 'string' &&
    job.id.length > 0 &&
    job.id.length <= MAX_SCHEDULED_WAKE_JOB_ID_LENGTH &&
    Number.isSafeInteger(job.dueAt) &&
    job.dueAt >= 0 &&
    job.dueAt <= state.timestamp);
  const [firstJob] = actual;
  if (
    !firstJob ||
    firstJob.dueAt !== tx.data.dueAt ||
    !actualIsCanonical ||
    !actualIsUnique ||
    !actualIsStructurallyValid
  ) {
    throw new Error(`SCHEDULED_WAKE_INVALID_PAYLOAD: jobs=${safeStringify(tx.data.jobs)}`);
  }
};

/**
 * A wake is frame metadata, not an ordinary user command. It must be the
 * unique first transaction so every validator runs scheduled work against the
 * same pre-command EntityState.
 */
export const getScheduledWakeFrameOrderError = (entityTxs: readonly EntityTx[]): string | null => {
  const wakeIndexes = entityTxs.flatMap((tx, index) => tx.type === 'scheduledWake' ? [index] : []);
  return wakeIndexes.length === 0 || (wakeIndexes.length === 1 && wakeIndexes[0] === 0)
    ? null
    : `SCHEDULED_WAKE_FRAME_ORDER_INVALID: indexes=${wakeIndexes.join(',')}`;
};
