import type { EntityInput, EntityLeaderTimeoutVote, EntityLeaderTimeoutVoteBody, EntityReplica, EntityState } from '../../entity/types';
import type { RuntimeReplica } from '../types';
import type { EntityTx } from '../../types/entity-tx';
import { crontabTaskDueAt, crontabTaskHasPendingWork } from '../../entity/scheduler';
import { collectDerivedDeadlines, earliestDerivedDeadline } from '../../entity/scheduler/derived-deadlines';
import {
  MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS,
  type ScheduledWakeJob,
  type ScheduledWakeTx,
} from '../../entity/scheduler/wake/scheduled-wake-validation';
import { compareStableText } from '../../protocol/serialization';
import {
  buildPreparedFrameEvidence,
  buildReplicaLeaderVoteBody,
  getEntityLeaderTimeoutMs,
  hasEntityLeaderWork,
  isReplicaProposalLeader,
  leaderVoteCollectionKey,
  markLocalEntityLeaderTimeoutVote,
} from '../../entity/consensus/leader';
import { calculateQuorumPower } from '../../entity/consensus/config-validation';
import { cloneEntityBftQC } from '../../entity/consensus/leader/bft-votes';
import { getNextAuthority } from '../../entity/consensus/authority/board-activation';
import { getMemberSyncDueAt } from '../../entity/consensus/authority/member-sync';
import { boardSyncInput } from '../delivery/topology/board-sync';
import { silentEntityIds } from '../replica/lifecycle';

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
    index = { heap: [], consumed: [], generations: new Map(), replicas: new Map(), initialized: false };
    env.infrastructure.scheduledWakeIndex = index;
  }
  return index;
};

export const entityNeedsPeriodicWake = (replica: EntityReplica): boolean => {
  for (const method of replica.state.crontabState?.tasks.keys() ?? []) {
    if (crontabTaskHasPendingWork(replica.state, method)) return true;
  }
  return false;
};

export const collectDueScheduledWakeJobs = (
  state: EntityState,
  now: number,
  includePeriodicTasks: boolean,
): ScheduledWakeJob[] => {
  const jobs: ScheduledWakeJob[] = collectDerivedDeadlines(state, now)
    .map(deadline => ({ kind: 'hook' as const, id: deadline.id, dueAt: deadline.triggerAt }));
  for (const hook of state.crontabState?.hooks?.values() ?? []) {
    if (hook.triggerAt <= now) jobs.push({ kind: 'hook', id: hook.id, dueAt: hook.triggerAt });
  }
  if (includePeriodicTasks) {
    for (const task of state.crontabState?.tasks?.values() ?? []) {
      const dueAt = crontabTaskDueAt(state, task);
      if (
        task.enabled &&
        crontabTaskHasPendingWork(state, task.method) &&
        dueAt <= now
      ) jobs.push({ kind: 'task', id: task.method, dueAt });
    }
  }
  return jobs.sort((left, right) =>
    left.dueAt - right.dueAt || compareStableText(left.kind, right.kind) || compareStableText(left.id, right.id));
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
  if ((leads && !votes?.size) || !hasEntityLeaderWork(authorityReplica)) return null;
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
  return {
    body,
    dueAt: (authorityReplica.lastConsensusProgressAt ?? authorityReplica.state.timestamp) + getEntityLeaderTimeoutMs(body.toView),
  };
};

const nextReplicaDeadline = (env: RuntimeReplica, replica: EntityReplica): number | null => {
  // A due hook of a silent network waits: it would sign over old chain state (setRuntimeDeliveryReady).
  if (silentEntityIds(env).has(replica.entityId.toLowerCase())) return null;
  if (replica.memberSync) return getMemberSyncDueAt(env, replica);
  const leaderTimeout = pendingLeaderTimeout(env, replica)?.dueAt ?? Infinity;
  const { replica: authorityReplica } = getNextAuthority(env, replica);
  if (!isReplicaProposalLeader(authorityReplica)) return Number.isFinite(leaderTimeout) ? leaderTimeout : null;
  let next = Math.min(leaderTimeout, earliestDerivedDeadline(authorityReplica.state) ?? Infinity);
  for (const hook of authorityReplica.state.crontabState?.hooks?.values() ?? []) {
    next = Math.min(next, hook.triggerAt);
  }
  if (entityNeedsPeriodicWake(authorityReplica)) {
    for (const task of authorityReplica.state.crontabState?.tasks?.values() ?? []) {
      if (!task.enabled) continue;
      if (!crontabTaskHasPendingWork(authorityReplica.state, task.method)) continue;
      next = Math.min(next, crontabTaskDueAt(authorityReplica.state, task));
    }
  }
  return Number.isFinite(next) ? next : null;
};

const refreshReplica = (env: RuntimeReplica, replica: EntityReplica): void => {
  const index = getIndex(env);
  const key = replicaKey(replica.entityId, replica.signerId);
  index.replicas.set(key, replica);
  const generation = (index.generations.get(key) ?? 0) + 1;
  index.generations.set(key, generation);
  const dueAt = nextReplicaDeadline(env, replica);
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
    // Advance and retain the tombstone. Deleting or merely retaining the old
    // generation lets a detached replica's heap entry remain valid until the
    // same signer/entity pair is imported again.
    index.generations.set(key, (index.generations.get(key) ?? 0) + 1);
  }
};

/**
 * Publish boundary of a frame. Afterwards the index equals a full rebuild, at the cost of the
 * replicas the frame replaced: an unchanged replica keeps its entry, and a consumed deadline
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

export const createDueScheduledWakeInputs = (env: RuntimeReplica, now: number): EntityInput[] => {
  const next = peekValidDeadline(env);
  if (!next || next.dueAt > now) return [];

  const inputs: EntityInput[] = [];
  const queued = new Set((env.runtimeMempool?.entityInputs ?? [])
    .filter(input => input.leaderTimeoutVote || (input.bftMessage?.kind === 'sync' && 'ask' in input.bftMessage) ||
      input.entityTxs?.some(tx => tx.type === 'scheduledWake'))
    .map(input => replicaKey(input.entityId, input.signerId)));
  for (const replica of env.state.eReplicas.values()) {
    // A held seat proposes nothing, so a wake in its queue stays there. It must not keep the seat from asking.
    if (!replica.memberSync && replica.mempool.some(tx => tx.type === 'scheduledWake')) {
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
      refreshReplica(env, replica);
      continue;
    }
    if (timedOut) {
      const { body } = leaderTimeout;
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
      inputs.push({
        entityId: replica.entityId,
        signerId: replica.signerId,
        leaderTimeoutVote: vote,
      });
      index.consumed.push(entry);
      queued.add(key);
      continue;
    }
    // Jobs are advisory diagnostics. Execution recomputes and drains the full
    // canonical due set from EntityState at frame timestamp.
    const jobs = collectDueScheduledWakeJobs(replica.state, now, entityNeedsPeriodicWake(replica))
      .slice(0, MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS);
    const firstJob = jobs[0];
    if (!firstJob) {
      refreshReplica(env, replica);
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
