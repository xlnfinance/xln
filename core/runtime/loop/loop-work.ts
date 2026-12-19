import { hasProposableAccount } from '../../entity/consensus/account/work-index';
import { isEntityActiveLeader } from '../../entity/consensus/leader';
import {
  entityRequiresJPrefixCertificate,
  getLocalJPrefixAttestableHeight,
  hasCurrentRoundJPrefixAttestation,
  hasPendingLocalJEvent,
  isFrozenBaseJPrefixRollAuthorized,
} from '../../jurisdiction/machine/history/j-prefix-consensus.ts';
import { getWallClockMs } from '../../support/time.ts';
import {
  generateHookPingsWithDeps,
  getNextWallClockWakeTimestamp,
  hasDueEntityHooksWithDeps,
} from '../mempool/wake.ts';
import { requireRuntimeMempool } from '../mempool/input-queue.ts';
import { isAwaitingHostedAccountAck } from '../mempool/hosted-account-ack';
import { ensureRuntimeConfig } from './loop-environment.ts';
import { enqueueRuntimeInputs } from './loop-envelope.ts';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope.ts';
import { hasReadyCommittedJOutbox } from '../j-submit/j-submit-state.ts';
import { hasDueJurisdictionImport } from '../j-submit/jurisdiction-import.ts';
import type { EntityInput, EntityReplica } from '../../entity/types.ts';
import type { RoutedEntityInput, RuntimeReplica, RuntimeInput, RuntimeTx } from '../types.ts';
import type { JInput } from '../../jurisdiction/machine/input';
import { atomicCrossJInputCohortKey } from '../delivery/topology/entity-routing.ts';
import { hasDeliverableCommittedOutputs } from '../delivery/dispatch.ts';

import { createStructuredLogger } from '../../support/logger.ts';

const loopWorkLog = createStructuredLogger('runtime.loop-work');

export type RuntimeWorkDeps = {
  runtimeInputHasQueuedWork(input: RuntimeInput): boolean;
};

const entityJPrefixReadyForWake = (replica: EntityReplica): boolean => {
  const prefixNeeded =
    entityRequiresJPrefixCertificate(replica.state) ||
    hasPendingLocalJEvent(replica.state, replica.jHistory);
  if (!prefixNeeded || replica.jPrefixRound?.certificate) return true;
  if (hasCurrentRoundJPrefixAttestation(replica)) return false;
  return Boolean(
    replica.jHistory &&
    getLocalJPrefixAttestableHeight(replica.state, replica.jHistory) !== null,
  );
};

const suppressedWakeLogAt = new Map<string, number>();
const SUPPRESSED_WAKE_LOG_INTERVAL_MS = 10_000;

// A leader replica holding mempool txs but denied a wake is invisible from the
// outside: the Runtime idles, the command sits, and the caller times out with
// no error anywhere. Name the exact suppressor so a stall names its cause.
const logSuppressedEntityMempoolWake = (replica: EntityReplica, reason: string): void => {
  const key = `${replica.entityId}:${reason}`;
  const now = Date.now();
  if (now - (suppressedWakeLogAt.get(key) ?? 0) < SUPPRESSED_WAKE_LOG_INTERVAL_MS) return;
  suppressedWakeLogAt.set(key, now);
  loopWorkLog.info('entity.mempool_wake_suppressed', {
    entityId: replica.entityId,
    signerId: replica.signerId,
    reason,
    mempool: replica.mempool.length,
    mempoolTxTypes: [...new Set(replica.mempool.map(tx => tx.type))].slice(0, 6),
    hasProposal: Boolean(replica.proposal),
    hasLockedFrame: Boolean(replica.lockedFrame),
    jPrefixCertificate: Boolean(replica.jPrefixRound?.certificate),
    entityHeight: replica.state.height,
  });
};

const entityMempoolNeedsWake = (replica: EntityReplica): boolean => {
  if (!isEntityActiveLeader(replica)) return false;
  const hasWork =
    replica.mempool.length > 0 ||
    Boolean(
      replica.jPrefixRound?.certificate &&
      replica.jPrefixRound.certificate.selected.scannedThroughHeight >
        replica.state.lastFinalizedJHeight,
    ) ||
    isFrozenBaseJPrefixRollAuthorized(replica, replica.jPrefixRound?.certificate);
  if (!hasWork) return false;
  if (!entityJPrefixReadyForWake(replica)) {
    logSuppressedEntityMempoolWake(replica, 'j-prefix-round-incomplete');
    return false;
  }
  if (replica.proposal) {
    logSuppressedEntityMempoolWake(replica, 'proposal-in-flight');
    return false;
  }
  if (replica.lockedFrame) {
    logSuppressedEntityMempoolWake(replica, 'locked-frame');
    return false;
  }
  return true;
};

export type ReplicaMempoolWakeInputs = {
  entityInputs: EntityInput[];
  accountInputs: EntityInput[];
};

const replicaWakeIds = (replica: EntityReplica): { entityId: string; signerId: string } | null => {
  const entityId = String(replica.entityId || replica.state.entityId).trim().toLowerCase();
  const signerId = String(replica.signerId || '').trim().toLowerCase();
  if (!entityId || !signerId) return null;
  return { entityId, signerId };
};

export const collectReplicaMempoolWakeInputs = (env: RuntimeReplica): ReplicaMempoolWakeInputs => {
  const entityInputs: EntityInput[] = [];
  const accountInputs: EntityInput[] = [];
  for (const replica of env.state.eReplicas.values()) {
    const ids = replicaWakeIds(replica);
    if (!ids) continue;
    // Implicit local wakeups would ask the Runtime to sign queued Account
    // work. The hosted wallet owns that signature even with an empty J round.
    if (env.infrastructure?.hostedWalletSignerId === ids.signerId) continue;
    if (entityMempoolNeedsWake(replica)) entityInputs.push({ ...ids, entityTxs: [] });
    if (hasProposableAccount(replica.state)) accountInputs.push({ ...ids, entityTxs: [] });
  }
  return { entityInputs, accountInputs };
};

const runtimeWakeDeps = {
  requireRuntimeMempool,
  enqueueRuntimeInputs: (
    env: RuntimeReplica,
    inputs?: EntityInput[],
    runtimeTxs?: RuntimeTx[],
    jInputs?: JInput[],
    explicitTimestamp?: number,
  ) => enqueueRuntimeInputs(env, inputs, runtimeTxs, jInputs, explicitTimestamp, { localContinuation: true }),
  getRuntimeNowMs: (env: RuntimeReplica) => env.state.timestamp ?? 0,
};

const hasDueEntityHooks = (env: RuntimeReplica): boolean =>
  hasDueEntityHooksWithDeps(env, runtimeWakeDeps);

export const resolveRuntimeWorkReason = (
  env: RuntimeReplica,
  deps: RuntimeWorkDeps,
): string | null => {
  const mempool = requireRuntimeMempool(env);
  const jCatchupFenced = isJCatchupFenced(env);
  if (!jCatchupFenced && hasReadyCommittedJOutbox(env)) return 'committed-j-outbox';
  if (hasDueJurisdictionImport(env)) return 'jurisdiction-import';
  const hasEntityWork = env.infrastructure?.hostedWalletSignerId
    ? mempool.entityInputs.some(input => !isAwaitingHostedAccountAck(env, input))
    : mempool.entityInputs.length > 0;
  if (mempool.runtimeTxs.length > 0 || hasEntityWork) return 'runtime-mempool';
  if ((mempool.jInputs?.length ?? 0) > 0) return 'j-input';
  if (
    !env.infrastructure?.hostedWalletSignerId && deps.runtimeInputHasQueuedWork(mempool) &&
    (mempool.queuedAt ?? 0) > (env.state.timestamp ?? 0)
  ) {
    return 'future-queued-input';
  }
  if (env.pendingOutputs?.length) return 'pending-output';
  if (hasDeliverableCommittedOutputs(env)) return 'committed-network-outbox';
  if (env.networkInbox?.length) return 'network-inbox';
  const replicaWakes = collectReplicaMempoolWakeInputs(env);
  if (replicaWakes.entityInputs.length > 0) return 'entity-mempool';
  if (replicaWakes.accountInputs.length > 0) return 'account-mempool';
  // Quiesce drains only work accepted before its ingress fence. Timers remain
  // durable and fire after explicit resume.
  if (!env.infrastructure?.persistenceQuiescing && !jCatchupFenced && hasDueEntityHooks(env)) {
    return 'entity-hook';
  }
  return null;
};

export const prioritizeJEventFrame = (
  runtimeInput: RuntimeInput,
  mempool: RuntimeInput,
  timestamp: number,
): boolean => {
  const priorityInputs: EntityInput[] = [];
  const deferredInputs: EntityInput[] = [];
  for (const input of runtimeInput.entityInputs) {
    if (atomicCrossJInputCohortKey(input)) {
      deferredInputs.push(input);
      continue;
    }
    const txs = input.entityTxs ?? [];
    const jEventTxs = txs.filter(tx => tx.type === 'j_event');
    const otherTxs = txs.filter(tx => tx.type !== 'j_event');
    const hasConsensusLane = Boolean(
      input.proposedFrame ||
      input.hashPrecommitFrame ||
      input.hashPrecommits?.size ||
      input.jPrefixAttestations?.size ||
      input.leaderTimeoutVote,
    );
    if (jEventTxs.length > 0) {
      const {
        proposedFrame: _proposedFrame,
        hashPrecommitFrame: _hashPrecommitFrame,
        hashPrecommits: _hashPrecommits,
        jPrefixAttestations: _jPrefixAttestations,
        leaderTimeoutVote: _leaderTimeoutVote,
        ...transactionLane
      } = input;
      priorityInputs.push({ ...transactionLane, entityTxs: jEventTxs });
    }
    if (otherTxs.length > 0 || hasConsensusLane) {
      const deferred: EntityInput = { ...input, entityTxs: otherTxs };
      if (otherTxs.length === 0) delete deferred.entityTxs;
      deferredInputs.push(deferred);
    }
  }
  if (priorityInputs.length === 0 || deferredInputs.length === 0) return false;
  // Chain observations are frame-boundary facts. Commit them before local
  // follow-up work can build against stale sentBatch/nonces/reserves.
  runtimeInput.entityInputs = priorityInputs;
  mempool.entityInputs = [...deferredInputs, ...mempool.entityInputs];
  mempool.queuedAt ??= timestamp;
  return true;
};

export const applyEntityInputFrameCap = (
  runtimeInput: RuntimeInput,
  mempool: RuntimeInput,
  maxInputs: number,
  timestamp: number,
): boolean => {
  const limit = Math.max(0, Math.floor(Number(maxInputs)));
  if (limit <= 0 || runtimeInput.entityInputs.length <= limit) return false;
  const selectedCount = selectAtomicPrefix(runtimeInput.entityInputs, limit, () => 1);
  const deferred = runtimeInput.entityInputs.slice(selectedCount);
  runtimeInput.entityInputs = runtimeInput.entityInputs.slice(0, selectedCount);
  mempool.entityInputs = [...deferred, ...mempool.entityInputs];
  mempool.queuedAt ??= timestamp;
  return true;
};

type AtomicCapInput = EntityInput & Pick<
  RoutedEntityInput,
  'atomicCrossJurisdictionPair' | 'sourceRuntimeFrame'
>;

const atomicCrossJFrameKey = (input: AtomicCapInput): string | null => {
  return atomicCrossJInputCohortKey(input);
};

const selectAtomicPrefix = (
  inputs: readonly AtomicCapInput[],
  limit: number,
  weightOf: (input: AtomicCapInput) => number,
): number => {
  const lastIndexByKey = new Map<string, number>();
  for (let index = 0; index < inputs.length; index += 1) {
    const key = atomicCrossJFrameKey(inputs[index]!);
    if (key) lastIndexByKey.set(key, index);
  }

  let cursor = 0;
  let selectedWeight = 0;
  while (cursor < inputs.length) {
    let end = cursor;
    let unitWeight = 0;
    for (let index = cursor; index <= end; index += 1) {
      const input = inputs[index]!;
      const key = atomicCrossJFrameKey(input);
      if (key) end = Math.max(end, lastIndexByKey.get(key) ?? index);
      unitWeight += weightOf(input);
    }
    if (selectedWeight > 0 && selectedWeight + unitWeight > limit) break;
    cursor = end + 1;
    selectedWeight += unitWeight;
    if (selectedWeight >= limit) break;
  }
  return cursor;
};

export const applyEntityTxFrameCap = (
  runtimeInput: RuntimeInput,
  mempool: RuntimeInput,
  maxTxs: number,
  timestamp: number,
): boolean => {
  const limit = Math.max(0, Math.floor(Number(maxTxs)));
  if (limit <= 0) return false;
  const selectedCount = selectAtomicPrefix(
    runtimeInput.entityInputs,
    limit,
    input => input.entityTxs?.length ?? 0,
  );
  if (selectedCount >= runtimeInput.entityInputs.length) return false;
  const deferred = runtimeInput.entityInputs.slice(selectedCount);
  runtimeInput.entityInputs = runtimeInput.entityInputs.slice(0, selectedCount);
  mempool.entityInputs = [...deferred, ...mempool.entityInputs];
  mempool.queuedAt ??= timestamp;
  return true;
};

export const resolveNextWallClockWakeTimestamp = (
  env: RuntimeReplica,
): number | null => {
  return getNextWallClockWakeTimestamp(env);
};

/**
 * The j-catchup fence: until every watcher completes its first authenticated
 * pass, local J state may be stale. Scheduled hooks (dispute finalize, HTLC
 * timeouts, J retries) would create new obligations from it, so they wait.
 * Authenticated catch-up input still processes; timers stay durable.
 */
export const isJCatchupFenced = (env: RuntimeReplica): boolean =>
  env.infrastructure?.entityInputsReady === false;

export const generateHookPings = (
  env: RuntimeReplica,
  nowMs = env.state.timestamp ?? 0,
  queuedAt = env.state.timestamp ?? 0,
): void => {
  if (env.infrastructure?.persistenceQuiescing || isJCatchupFenced(env)) return;
  generateHookPingsWithDeps(env, runtimeWakeDeps, nowMs, queuedAt);
};

export const isRuntimeFrameReady = (
  env: RuntimeReplica,
  now: number,
): boolean => {
  if (env.scenarioMode) return true;
  const periodMs = getRuntimeFramePeriodMs(env);
  if (periodMs <= 0) return true;
  const lastFrameStartedAt = ensureRuntimeInfrastructure(env).lastFrameStartedAt;
  if (
    typeof lastFrameStartedAt !== 'number' ||
    !Number.isFinite(lastFrameStartedAt) ||
    lastFrameStartedAt <= 0
  ) {
    return true;
  }
  return Math.max(0, now - lastFrameStartedAt) >= periodMs;
};

export const getRuntimeFramePeriodMs = (env: RuntimeReplica): number => {
  if (env.scenarioMode) return 0;
  const rawDelayMs = ensureRuntimeConfig(env).minFrameDelayMs;
  if (typeof rawDelayMs !== 'number' || !Number.isSafeInteger(rawDelayMs) || rawDelayMs < 0) {
    throw new Error(`RUNTIME_MIN_FRAME_DELAY_MS_INVALID:${String(rawDelayMs)}`);
  }
  return rawDelayMs;
};

export const getRemainingRuntimeFrameDelayMs = (env: RuntimeReplica): number => {
  const periodMs = getRuntimeFramePeriodMs(env);
  if (periodMs <= 0) return 0;
  const lastFrameStartedAt = ensureRuntimeInfrastructure(env).lastFrameStartedAt;
  if (
    typeof lastFrameStartedAt !== 'number' ||
    !Number.isFinite(lastFrameStartedAt) ||
    lastFrameStartedAt <= 0
  ) {
    return 0;
  }
  return Math.max(0, periodMs - Math.max(0, getWallClockMs() - lastFrameStartedAt));
};
