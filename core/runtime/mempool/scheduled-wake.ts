import type { EntityInput, EntityLeaderTimeoutVote, EntityLeaderTimeoutVoteBody, EntityReplica, EntityState } from '../../entity/types';
import type { RuntimeReplica } from '../types';
import type { EntityTx } from '../../types/entity-tx';
import type { CrontabTaskState } from '../../entity/scheduler/types';
import { crontabTaskDueAt, hubRebalanceReadsAccounts } from '../../entity/scheduler';
import { collectDerivedDeadlines, earliestDerivedDeadline } from '../../entity/scheduler/derived-deadlines';
import {
  HELD_JOB_SUFFIX,
  MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS,
  type ScheduledWakeJob,
  type ScheduledWakeTx,
} from '../../entity/scheduler/wake/scheduled-wake-validation';
import { compareStableText } from '../../protocol/serialization';
import {
  buildPreparedFrameEvidence,
  buildReplicaLeaderVoteBody,
  getEntityLeaderTimeoutMs,
  hasActiveEntityLeaderWork,
  hasEntityLeaderWork,
  isReplicaProposalLeader,
  leaderVoteCollectionKey,
  markLocalEntityLeaderTimeoutVote,
} from '../../entity/consensus/leader';
import { calculateQuorumPower } from '../../entity/consensus/config-validation';
import { cloneEntityBftQC } from '../../entity/consensus/leader/bft-votes';
import { getNextAuthority } from '../../entity/consensus/authority/board-activation';
import { getMemberSyncDueAt } from '../../entity/consensus/authority/member-sync';
import { hasProposableAccount } from '../../entity/consensus/account/work-index';
import { boardSyncInput } from '../delivery/topology/board-sync';
import { silentEntityIds } from '../replica/lifecycle';
import { listHeldEnds } from '../registration/reveal-carrier';

type DeadlineEntry = {
  dueAt: number;
  entityId: string;
  signerId: string;
  generation: number;
};

type DeadlineIndex = {
  heap: DeadlineEntry[];
  /**
   * Deadlines taken out of the heap for a wake that is queued. Until publish they stay out and
   * their replicas count as queued: the hook ping that runs after apply cannot see a wake the
   * frame deferred into its detached input, and apply may have derived that replica again.
   */
  consumed: DeadlineEntry[];
  generations: Map<string, number>;
  replicas: Map<string, EntityReplica>;
  hubAnswers: Map<string, { askedAt: number; dueAt: number | null }>;
  initialized: boolean;
};

const LOCAL_SCHEDULED_WAKE = Symbol.for('xln.runtime.scheduled-wake.local');

const replicaKey = (entityId: string, signerId: string): string =>
  `${entityId.toLowerCase()}:${signerId.toLowerCase()}`;

/** A heap entry counts only while no later derivation of its replica replaced it. */
const isCurrentDeadline = (index: DeadlineIndex, entry: DeadlineEntry): boolean =>
  index.generations.get(replicaKey(entry.entityId, entry.signerId)) === entry.generation;

const compareDeadline = (left: DeadlineEntry, right: DeadlineEntry): number =>
  left.dueAt - right.dueAt ||
  compareStableText(left.entityId, right.entityId) ||
  compareStableText(left.signerId, right.signerId) ||
  left.generation - right.generation;

const heapPush = (heap: DeadlineEntry[], entry: DeadlineEntry): void => {
  heap.push(entry);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    const parentEntry = heap[parent];
    const currentEntry = heap[index];
    if (!parentEntry || !currentEntry || compareDeadline(parentEntry, currentEntry) <= 0) break;
    heap[parent] = currentEntry;
    heap[index] = parentEntry;
    index = parent;
  }
};

const heapPop = (heap: DeadlineEntry[]): DeadlineEntry | undefined => {
  const first = heap[0];
  const last = heap.pop();
  if (!first || !last || heap.length === 0) return first;
  heap[0] = last;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    const right = left + 1;
    let smallest = index;
    let smallestEntry = heap[smallest];
    const leftEntry = heap[left];
    if (leftEntry && smallestEntry && compareDeadline(leftEntry, smallestEntry) < 0) {
      smallest = left;
      smallestEntry = leftEntry;
    }
    const rightEntry = heap[right];
    if (rightEntry && smallestEntry && compareDeadline(rightEntry, smallestEntry) < 0) {
      smallest = right;
      smallestEntry = rightEntry;
    }
    const currentEntry = heap[index];
    if (smallest === index || !smallestEntry || !currentEntry) break;
    heap[index] = smallestEntry;
    heap[smallest] = currentEntry;
    index = smallest;
  }
  return first;
};

const getIndex = (env: RuntimeReplica): DeadlineIndex => {
  if (!env.infrastructure) env.infrastructure = {};
  let index = env.infrastructure.scheduledWakeIndex;
  if (!index) {
    index = { heap: [], consumed: [], generations: new Map(), replicas: new Map(), hubAnswers: new Map(), initialized: false };
    env.infrastructure.scheduledWakeIndex = index;
  }
  return index;
};

const compareJobs = (left: ScheduledWakeJob, right: ScheduledWakeJob): number =>
  left.dueAt - right.dueAt || compareStableText(left.kind, right.kind) || compareStableText(left.id, right.id);

export const collectDueScheduledWakeJobs = (
  state: EntityState,
  now: number,
  includePeriodicTasks: boolean,
  taskDueAt: (task: CrontabTaskState) => number | null = task => crontabTaskDueAt(state, task),
): ScheduledWakeJob[] => {
  const jobs: ScheduledWakeJob[] = collectDerivedDeadlines(state, now)
    .map(deadline => ({ kind: 'hook' as const, id: deadline.id, dueAt: deadline.triggerAt }));
  for (const hook of state.crontabState?.hooks?.values() ?? []) {
    if (hook.triggerAt <= now) jobs.push({ kind: 'hook', id: hook.id, dueAt: hook.triggerAt });
  }
  if (includePeriodicTasks) {
    for (const task of state.crontabState?.tasks?.values() ?? []) {
      const dueAt = taskDueAt(task);
      if (dueAt !== null && dueAt <= now) jobs.push({ kind: 'task', id: task.method, dueAt });
    }
  }
  return jobs.sort(compareJobs);
};

/** The first deadline that only the leader may sign, apart from the periodic tasks. */
const earliestLeaderJob = (state: EntityState): number => {
  let earliest = earliestDerivedDeadline(state) ?? Infinity;
  for (const hook of state.crontabState?.hooks?.values() ?? []) earliest = Math.min(earliest, hook.triggerAt);
  return earliest;
};

/**
 * Since when this replica waits for the leader. Null: nothing here needs one.
 *
 * INVARIANT: passive work (a peer owes the answer, or a settlement waits for one) costs the board one leader change in
 * all, from view 0. It proves nothing about the leader, and no leader can finish it, so a second change would be the
 * first of an endless row. An Account that can propose now, and an overdue deadline, have no such limit: a healthy
 * leader signs both at once, so they prove that this one is gone, and a payment may depend on it.
 */
const leaderWaitedSince = (env: RuntimeReplica, replica: EntityReplica, hasVoters: boolean): number | null => {
  const { state } = replica;
  const progressAt = replica.lastConsensusProgressAt ?? state.timestamp;
  if (hasActiveEntityLeaderWork(replica)) return progressAt;
  const replacedOnce = (state.leaderState?.view ?? 0) > 0;
  if (hasEntityLeaderWork(replica) && (hasVoters || !replacedOnce || hasProposableAccount(env, state))) return progressAt;
  const jobAt = earliestLeaderJob(state);
  return Number.isFinite(jobAt) ? Math.max(progressAt, jobAt) : null;
};

/**
 * The vote this replica signs against the current leader once its work has waited a full timeout.
 * A signed vote is final: that seat never signs in the abandoned view again.
 */
const pendingLeaderTimeout = (
  env: RuntimeReplica,
  replica: EntityReplica,
): { body: EntityLeaderTimeoutVoteBody; dueAt: number } | null => {
  const { replica: authorityReplica } = getNextAuthority(env, replica);
  const { config } = authorityReplica.state;
  if (!config.validators.some(id => id.toLowerCase() === authorityReplica.signerId.toLowerCase())) return null;
  const votes = authorityReplica.leaderVotes;
  const leads = isReplicaProposalLeader(authorityReplica);
  if (leads && !votes?.size) return null;
  const body = buildReplicaLeaderVoteBody(authorityReplica);
  // A board that cannot commit without its leader gains nothing from another one. It waits for
  // that device to return: a vote here would only cost both a new view and its full timeout.
  const others = config.validators.filter(signerId => signerId.toLowerCase() !== body.previousLeaderId);
  if (calculateQuorumPower(config, others) < config.threshold) return null;
  const key = leaderVoteCollectionKey(body);
  const voters = [...votes ?? []].filter(([, vote]) => leaderVoteCollectionKey(vote) === key).map(([voterId]) => voterId);
  if (voters.includes(authorityReplica.signerId.toLowerCase())) return null;
  // A leader follows only a seat that already gave up on it, and only when its own work is stuck too.
  if (leads && voters.length === 0) return null;
  const since = leaderWaitedSince(env, authorityReplica, voters.length > 0);
  return since === null ? null : { body, dueAt: since + getEntityLeaderTimeoutMs(body.toView) };
};

/**
 * The question about a Hub's task reads every waiting Account, and a busy Hub commits many frames a second.
 *
 * INVARIANT: a frame asks at most once per interval of the task. In between the deadline is the earlier of the last
 * answer and the end of the interval; `createDueScheduledWakeInputs` asks the state itself before it signs a wake.
 */
const askHubTask = (index: DeadlineIndex, key: string, state: EntityState, task: CrontabTaskState, now: number): number | null => {
  const tickAt = task.lastRun + task.intervalMs;
  if (!task.enabled || !hubRebalanceReadsAccounts(state)) return crontabTaskDueAt(state, task);
  if (now < tickAt) return tickAt;
  const dueAt = crontabTaskDueAt(state, task);
  index.hubAnswers.set(key, { askedAt: now, dueAt });
  return dueAt;
};

const hubTaskDeadline = (
  index: DeadlineIndex, key: string, state: EntityState, task: CrontabTaskState, now: number, answered: boolean,
): number | null => {
  const last = index.hubAnswers.get(key);
  if (!last || !task.enabled || !hubRebalanceReadsAccounts(state)) return askHubTask(index, key, state, task, now);
  if (answered && last.askedAt === now) return last.dueAt;
  const askAgainAt = last.askedAt + task.intervalMs;
  if (now < last.askedAt || now >= askAgainAt) return askHubTask(index, key, state, task, now);
  return Math.max(task.lastRun + task.intervalMs, Math.min(last.dueAt ?? Infinity, askAgainAt));
};

const nextReplicaDeadline = (env: RuntimeReplica, replica: EntityReplica, now: number, answered: boolean): number | null => {
  // A due hook of a silent network waits: it would sign over old chain state (setRuntimeDeliveryReady).
  if (silentEntityIds(env).has(replica.entityId.toLowerCase())) return null;
  if (replica.memberSync) return getMemberSyncDueAt(env, replica);
  const leaderTimeout = pendingLeaderTimeout(env, replica)?.dueAt ?? Infinity;
  const { replica: authorityReplica } = getNextAuthority(env, replica);
  if (!isReplicaProposalLeader(authorityReplica)) return Number.isFinite(leaderTimeout) ? leaderTimeout : null;
  let next = Math.min(leaderTimeout, earliestLeaderJob(authorityReplica.state));
  for (const task of authorityReplica.state.crontabState?.tasks?.values() ?? []) {
    const key = replicaKey(replica.entityId, replica.signerId);
    next = Math.min(next, hubTaskDeadline(getIndex(env), key, authorityReplica.state, task, now, answered) ?? Infinity);
  }
  return Number.isFinite(next) ? next : null;
};

/** `answered`: this very state was asked at `now`, so its answer is exact. */
const refreshReplica = (
  env: RuntimeReplica, replica: EntityReplica, now = env.state.timestamp, answered = false,
): void => {
  const index = getIndex(env);
  const key = replicaKey(replica.entityId, replica.signerId);
  index.replicas.set(key, replica);
  const generation = (index.generations.get(key) ?? 0) + 1;
  index.generations.set(key, generation);
  const dueAt = nextReplicaDeadline(env, replica, now, answered);
  if (dueAt !== null) {
    heapPush(index.heap, {
      dueAt,
      entityId: replica.entityId,
      signerId: replica.signerId,
      generation,
    });
  }
};

/** Derives every replica from scratch. Loop start and restore use it; a frame never does. */
export const rebuildScheduledWakeIndex = (env: RuntimeReplica): void => {
  const index = getIndex(env);
  index.heap = [];
  index.consumed = [];
  index.generations.clear();
  index.replicas.clear();
  index.hubAnswers.clear();
  index.initialized = true;
  for (const replica of env.state.eReplicas.values()) refreshReplica(env, replica);
};

export const refreshScheduledWakeIndex = (env: RuntimeReplica, entityIds?: ReadonlySet<string>): void => {
  const index = getIndex(env);
  // Without named Entities every replica is derived again and no queued wake stays held.
  if (!index.initialized || !entityIds) {
    rebuildScheduledWakeIndex(env);
    return;
  }
  const normalized = new Set([...entityIds].map(entityId => entityId.toLowerCase()));
  const liveKeys = new Set<string>();
  for (const replica of env.state.eReplicas.values()) {
    const key = replicaKey(replica.entityId, replica.signerId);
    liveKeys.add(key);
    const indexedReplica = index.replicas.get(key);
    if (!indexedReplica || indexedReplica !== replica || normalized.has(replica.entityId.toLowerCase())) {
      refreshReplica(env, replica);
    }
  }
  for (const key of index.replicas.keys()) {
    if (liveKeys.has(key)) continue;
    index.replicas.delete(key);
    index.hubAnswers.delete(key);
    // Advance and retain the tombstone. Deleting or merely retaining the old
    // generation lets a detached replica's heap entry remain valid until the
    // same signer/entity pair is imported again.
    index.generations.set(key, (index.generations.get(key) ?? 0) + 1);
  }
};

/**
 * Publish boundary of a frame. Afterwards the index equals a full rebuild, except that a Hub's task may
 * be due for a question (`hubTaskDeadline`), at the cost of the replicas the frame replaced: an unchanged replica keeps its entry, and a consumed deadline
 * returns to the heap as it is.
 */
export const settleScheduledWakeIndex = (env: RuntimeReplica): void => {
  refreshScheduledWakeIndex(env, new Set());
  const index = getIndex(env);
  for (const entry of index.consumed) {
    if (isCurrentDeadline(index, entry)) heapPush(index.heap, entry);
  }
  index.consumed = [];
  // Each derivation leaves its predecessor in the heap. Drop them before they outnumber the live
  // entries: a sorted array is a valid heap.
  if (index.heap.length > 2 * index.replicas.size) {
    index.heap = index.heap.filter(entry => isCurrentDeadline(index, entry)).sort(compareDeadline);
  }
};

const peekValidDeadline = (env: RuntimeReplica): DeadlineEntry | null => {
  const index = getIndex(env);
  if (!index.initialized) rebuildScheduledWakeIndex(env);
  while (true) {
    const entry = index.heap[0];
    if (!entry) break;
    if (isCurrentDeadline(index, entry)) return entry;
    heapPop(index.heap);
  }
  return null;
};

export const getNextScheduledWakeTimestamp = (env: RuntimeReplica): number | null =>
  peekValidDeadline(env)?.dueAt ?? null;

const buildLeaderTimeoutVoteInput = (
  replica: EntityReplica,
  body: NonNullable<ReturnType<typeof pendingLeaderTimeout>>['body'],
): EntityInput => {
  const hasMatchingHighQC = Boolean(
    replica.lockedQC &&
    replica.lockedFrame &&
    replica.lockedQC.height === body.targetHeight &&
    replica.lockedQC.frameHash.toLowerCase() === replica.lockedFrame.hash.toLowerCase(),
  );
  const preparedFrame = hasMatchingHighQC ? buildPreparedFrameEvidence(replica.lockedFrame) : undefined;
  const vote: EntityLeaderTimeoutVote = {
    ...body,
    voterId: replica.signerId.toLowerCase(),
    signature: '',
    ...(hasMatchingHighQC && preparedFrame && replica.lockedQC
      ? { preparedFrame, highQC: cloneEntityBftQC(replica.lockedQC) }
      : {}),
  };
  markLocalEntityLeaderTimeoutVote(vote);
  return { entityId: replica.entityId, signerId: replica.signerId, leaderTimeoutVote: vote };
};

export const createDueScheduledWakeInputs = (env: RuntimeReplica, now: number): EntityInput[] => {
  const next = peekValidDeadline(env);
  if (!next || next.dueAt > now) return [];

  const inputs: EntityInput[] = [];
  const queued = new Set((env.runtimeMempool?.entityInputs ?? [])
    .filter(input => input.leaderTimeoutVote || (input.bftMessage?.kind === 'sync' && 'ask' in input.bftMessage) ||
      input.entityTxs?.some(tx => tx.type === 'scheduledWake'))
    .map(input => replicaKey(input.entityId, input.signerId)));
  for (const replica of env.state.eReplicas.values()) {
    // Only the active leader can propose a queued wake; stale non-leader wakes must not suppress timeouts.
    if (!replica.memberSync && replica.mempool.some(tx => tx.type === 'scheduledWake')
      && isReplicaProposalLeader(getNextAuthority(env, replica).replica)) {
      queued.add(replicaKey(replica.entityId, replica.signerId));
    }
  }

  const index = getIndex(env);
  for (const entry of index.consumed) queued.add(replicaKey(entry.entityId, entry.signerId));
  while (true) {
    const entry = peekValidDeadline(env);
    if (!entry || entry.dueAt > now) break;
    heapPop(index.heap);
    const key = replicaKey(entry.entityId, entry.signerId);
    const replica = index.replicas.get(key);
    if (!replica || queued.has(key)) {
      index.consumed.push(entry);
      continue;
    }
    if (replica.memberSync) {
      inputs.push(boardSyncInput(replica.entityId, replica.signerId, replica.signerId, 'again'));
      index.consumed.push(entry);
      queued.add(key);
      continue;
    }
    const leaderTimeout = pendingLeaderTimeout(env, replica);
    const timedOut = leaderTimeout !== null && leaderTimeout.dueAt <= now;
    const { replica: authorityReplica } = getNextAuthority(env, replica);
    if (!timedOut && !isReplicaProposalLeader(authorityReplica)) {
      refreshReplica(env, replica, now);
      continue;
    }
    if (timedOut) {
      inputs.push(buildLeaderTimeoutVoteInput(replica, leaderTimeout.body));
      index.consumed.push(entry);
      queued.add(key);
      continue;
    }
    // Jobs are advisory diagnostics, except that only a named dispute may end. Execution recomputes and drains the full
    // canonical due set from EntityState at frame timestamp. A held end gives its room to the others.
    const held = listHeldEnds(env, replica, now);
    const due = collectDueScheduledWakeJobs(replica.state, now, true, task =>
      askHubTask(index, key, replica.state, task, now));
    const jobs = [
      ...due.filter(({ id }) => !held.has(id)),
      ...due.filter(({ id }) => held.has(id)).map(job => ({ ...job, id: `${job.id}${HELD_JOB_SUFFIX}` })),
    ].slice(0, MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS).sort(compareJobs);
    const firstJob = jobs[0];
    if (!firstJob) {
      refreshReplica(env, replica, now, authorityReplica.state === replica.state);
      continue;
    }
    const tx: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: replica.signerId,
        dueAt: firstJob.dueAt,
        jobs,
      },
    };
    Object.defineProperty(tx, LOCAL_SCHEDULED_WAKE, { value: true, enumerable: false });
    inputs.push({ entityId: replica.entityId, signerId: replica.signerId, entityTxs: [tx] });
    index.consumed.push(entry);
    queued.add(key);
  }
  return inputs;
};

export const assertScheduledWakeTxAuthorized = (tx: EntityTx, replay: boolean): void => {
  if (
    tx.type !== 'scheduledWake' ||
    replay ||
    (tx as EntityTx & { [LOCAL_SCHEDULED_WAKE]?: boolean })[LOCAL_SCHEDULED_WAKE] === true
  ) return;
  throw new Error('SCHEDULED_WAKE_EXTERNAL_INGRESS_REJECTED');
};

export const deleteScheduledWakeIndex = (env: RuntimeReplica): void => {
  if (env.infrastructure) delete env.infrastructure.scheduledWakeIndex;
};
