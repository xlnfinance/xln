import { compareStableText } from '../../protocol/serialization';
import { LIMITS } from '../../config/constants';
import { hasProposableAccount } from '../../entity/consensus/account/work-index';
import { isEntityActiveLeader } from '../../entity/consensus/leader';
import { isSingleSignerEntity } from '../../entity/consensus/replica-validation';
import {
  entityRequiresJPrefixCertificate,
  getLocalJPrefixAttestableHeight,
  hasCurrentRoundJPrefixAttestation,
  hasPendingLocalJEvent,
  hasSignedCurrentRoundJPrefixAttestation,
  isFrozenBaseJPrefixRollAuthorized,
} from '../../jurisdiction/machine/history/j-prefix-consensus.ts';
import { getPerfMs, getWallClockMs } from '../../support/time.ts';
import { createStructuredLogger } from '../../support/logger.ts';
import {
  activePaymentHoldRetryAt,
  generateHookPingsWithDeps,
  getNextWallClockWakeTimestamp,
  hasDueEntityHooksWithDeps,
} from './wake.ts';
import { enqueueRuntimeInputs, requireRuntimeMempool } from './input-queue.ts';
import { ensureRuntimeConfig } from '../replica/environment.ts';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope.ts';
import { hasReadyCommittedJOutbox } from '../j-submit/j-submit-state.ts';
import { hasDueJurisdictionImport } from '../j-submit/jurisdiction-import.ts';
import type { EntityInput, EntityReplica } from '../../entity/types.ts';
import type { RoutedEntityInput, RuntimeReplica, RuntimeInput, RuntimeTx } from '../types.ts';
import type { JInput } from '../../jurisdiction/machine/input';
import { isCertifiedPrefixBeyondLocalHistory } from '../../entity/consensus/j-prefix/prefix-round.ts';
import { atomicPairInputsMatch } from '../admit/entity-input-atomic.ts';
import { atomicCrossJInputCohortKey } from '../delivery/topology/entity-routing.ts';
import { hasDeliverableCommittedOutputs } from '../delivery/dispatch.ts';

const loopWorkLog = createStructuredLogger('runtime.loop-work');

export type RuntimeWorkDeps = {
  runtimeInputHasQueuedWork(input: RuntimeInput): boolean;
};

const entityJPrefixReadyForWake = (replica: EntityReplica): boolean => {
  if (isCertifiedPrefixBeyondLocalHistory(replica, replica.jPrefixRound?.certificate)) return false;
  const prefixNeeded =
    entityRequiresJPrefixCertificate(replica.state) ||
    hasPendingLocalJEvent(replica.state, replica.jHistory);
  const singleSigner = isSingleSignerEntity(replica.state);
  if (
    !prefixNeeded ||
    (replica.jPrefixRound?.certificate && (!singleSigner || hasCurrentRoundJPrefixAttestation(replica)))
  ) {
    return true;
  }
  if (
    singleSigner
      ? hasCurrentRoundJPrefixAttestation(replica)
      : hasSignedCurrentRoundJPrefixAttestation(replica)
  ) return false;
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

/**
 * Work that cannot start a frame now must not wake the Runtime: each pass would change nothing and leave
 * no turn for the network that brings the missing vote.
 */
const replicaNeedsWake = (replica: EntityReplica, accountWork: boolean, nowMs: number): boolean => {
  if (!isEntityActiveLeader(replica)) return false;
  const hasJPrefixCertificate = Boolean(
    replica.jPrefixRound?.certificate &&
    replica.jPrefixRound.certificate.selected.scannedThroughHeight >
      replica.state.lastFinalizedJHeight,
  );
  const frozenBaseAuthorized = isFrozenBaseJPrefixRollAuthorized(
    replica,
    replica.jPrefixRound?.certificate,
  );
  const hasWork =
    accountWork ||
    replica.mempool.length > 0 ||
    hasJPrefixCertificate ||
    frozenBaseAuthorized;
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
  if (!accountWork && !hasJPrefixCertificate && !frozenBaseAuthorized) {
    const holdRetryAt = activePaymentHoldRetryAt(replica);
    if (holdRetryAt !== null && nowMs < holdRetryAt) {
      logSuppressedEntityMempoolWake(replica, 'payment-hold-backoff');
      return false;
    }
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

const replicaKeyOf = ({ entityId, signerId }: EntityInput): string => `${entityId}:${signerId}`;

const isReplicaConsensusWakeReady = (replica: EntityReplica): boolean =>
  isEntityActiveLeader(replica) &&
  !replica.proposal &&
  !replica.lockedFrame &&
  entityJPrefixReadyForWake(replica);

export const collectReplicaMempoolWakeInputs = (env: RuntimeReplica): ReplicaMempoolWakeInputs => {
  const entityInputs: EntityInput[] = [];
  const accountInputs: EntityInput[] = [];
  const nowMs = env.scenarioMode
    ? (env.state.timestamp ?? 0)
    : Math.max(env.state.timestamp ?? 0, getWallClockMs());
  for (const replica of env.state.eReplicas.values()) {
    const ids = replicaWakeIds(replica);
    // A held seat signs nothing, so its queue waits. Its own wake ends the hold (member-sync.ts).
    if (!ids || replica.memberSync) continue;
    if (replicaNeedsWake(replica, false, nowMs)) entityInputs.push({ ...ids, entityTxs: [] });
    if (isReplicaConsensusWakeReady(replica) && hasProposableAccount(env, replica.state)) {
      accountInputs.push({ ...ids, entityTxs: [] });
    }
  }
  // The Map keeps the order of import, or after a restart that of the store. Only the ids are the same everywhere.
  const byEntity = (left: EntityInput, right: EntityInput): number =>
    compareStableText(replicaKeyOf(left), replicaKeyOf(right));
  return { entityInputs: entityInputs.sort(byEntity), accountInputs: accountInputs.sort(byEntity) };
};

/** The queue and the wakes. An Entity that has an input in the queue gets no wake: its ready Accounts propose after it. */
export const buildRuntimeFrameInput = (
  env: RuntimeReplica,
  mempool: RuntimeInput,
): RuntimeInput => {
  const barrierIndex = mempool.runtimeTxs.findIndex(tx => tx.type === 'checkpointBarrier');
  if (barrierIndex === 0) {
    const barrier = mempool.runtimeTxs[0];
    if (barrier) {
      // Run the barrier strictly solo only once all earlier runtimeTxs have executed.
      // Draining happens solely in prepareRuntimeFrameInput so a built-and-abandoned
      // candidate never drops queued transactions or the barrier itself.
      return { runtimeTxs: [barrier], entityInputs: [] };
    }
  }
  const replicaWakes = collectReplicaMempoolWakeInputs(env);
  const automaticInputs = [
    ...replicaWakes.entityInputs,
    ...replicaWakes.accountInputs,
  ];
  const explicitKeys = new Set(
    mempool.entityInputs.map(input =>
      `${String(input.entityId || '').toLowerCase()}:${String(input.signerId || '').toLowerCase()}`),
  );
  const dedupedAutomaticInputs = automaticInputs.filter(input => {
    const key = `${input.entityId.toLowerCase()}:${input.signerId.toLowerCase()}`;
    if (explicitKeys.has(key)) return false;
    explicitKeys.add(key);
    return true;
  });
  const runtimeTxs = barrierIndex > 0
    ? mempool.runtimeTxs.slice(0, barrierIndex)
    : [...mempool.runtimeTxs];
  const runtimeInput: RuntimeInput = {
    runtimeTxs,
    entityInputs: [...mempool.entityInputs, ...dedupedAutomaticInputs],
    ...(mempool.jInputs?.length ? { jInputs: [...mempool.jInputs] } : {}),
  };
  return runtimeInput;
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

/** A wallet may group local orders only while its original FIFO is the sole
 * runnable work. ACKs, continuations, durable delivery and timers take priority. */
export const hasOnlySwapOffers = (env: RuntimeReplica): boolean => {
  const queue = requireRuntimeMempool(env);
  if (!queue.entityInputs.length || queue.runtimeTxs.length || queue.jInputs?.length ||
      env.infrastructure?.persistenceQuiescing || isJCatchupFenced(env) ||
      hasReadyCommittedJOutbox(env) || hasDueJurisdictionImport(env) ||
      (env.pendingNetworkOutputs?.length && hasDeliverableCommittedOutputs(env))) return false;
  // Each eligible row contains exactly one transaction. Never queue more
  // placements behind a full frame or repeatedly delay a capped prefix.
  const capacity = Math.min(
    LIMITS.MAX_RUNTIME_INPUT_ENTITY_INPUTS,
    env.infrastructure?.maxEntityInputsPerFrame ?? Infinity,
    env.infrastructure?.maxEntityTxsPerFrame ?? Infinity,
  );
  if (queue.entityInputs.length >= capacity) return false;
  // A routed offer may carry a signed peer frame or a validator vote.
  // Only plain local command envelopes may wait, including as the schema grows.
  if (!queue.entityInputs.every(input =>
    input.entityTxs?.length === 1 && input.entityTxs[0]?.type === 'placeSwapOffer' &&
    Object.keys(input).every(key => key === 'entityId' || key === 'signerId' || key === 'entityTxs'))) return false;
  const wakes = collectReplicaMempoolWakeInputs(env);
  return !wakes.entityInputs.length && !wakes.accountInputs.length && !hasDueEntityHooks(env);
};

export const resolveRuntimeWorkReason = (
  env: RuntimeReplica,
  deps: RuntimeWorkDeps,
): string | null => {
  const mempool = requireRuntimeMempool(env);
  const jCatchupFenced = isJCatchupFenced(env);
  if (!jCatchupFenced && hasReadyCommittedJOutbox(env)) return 'committed-j-outbox';
  if (hasDueJurisdictionImport(env)) return 'jurisdiction-import';
  if (mempool.runtimeTxs.length > 0 || mempool.entityInputs.length > 0) return 'runtime-mempool';
  if ((mempool.jInputs?.length ?? 0) > 0) return 'j-input';
  if (
    deps.runtimeInputHasQueuedWork(mempool) &&
    (mempool.queuedAt ?? 0) > (env.state.timestamp ?? 0)
  ) {
    return 'future-queued-input';
  }
  if (hasDeliverableCommittedOutputs(env)) return 'committed-network-outbox';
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
      input.bftMessage ||
      input.hashPrecommitFrame ||
      input.hashPrecommits?.size ||
      input.jPrefixAttestations?.size ||
      input.leaderTimeoutVote,
    );
    if (jEventTxs.length > 0) {
      const {
        proposedFrame: _proposedFrame,
        bftMessage: _bftMessage,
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

/**
 * Longest input prefix within `limit` that does not split an atomic pair.
 *
 * Pairs follow the same rule as the apply loop: two adjacent legs. Holding every
 * input of one pairKey together let a peer repeat the key across its envelopes
 * and grow the first unit past the Runtime input limit, which halted the Hub.
 */
const selectAtomicPrefix = (
  inputs: readonly RoutedEntityInput[],
  limit: number,
  weightOf: (input: RoutedEntityInput) => number,
): number => {
  let cursor = 0;
  let selectedWeight = 0;
  while (cursor === 0 || selectedWeight < limit) {
    const input = inputs[cursor];
    if (!input) break;
    const next = inputs[cursor + 1];
    const unit = atomicPairInputsMatch(input, next) ? [input, next] : [input];
    const unitWeight = unit.reduce((total, leg) => total + weightOf(leg), 0);
    if (selectedWeight > 0 && selectedWeight + unitWeight > limit) break;
    cursor += unit.length;
    selectedWeight += unitWeight;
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

export const getRuntimeFramePeriodMs = (env: RuntimeReplica): number => {
  if (env.scenarioMode) return 0;
  const rawDelayMs = ensureRuntimeConfig(env).minFrameDelayMs;
  if (typeof rawDelayMs !== 'number' || !Number.isSafeInteger(rawDelayMs) || rawDelayMs < 0) {
    throw new Error(`RUNTIME_MIN_FRAME_DELAY_MS_INVALID:${String(rawDelayMs)}`);
  }
  return rawDelayMs;
};

/** The pause between frames follows the monotonic clock: a corrected system clock must not stretch it. */
export const getRemainingRuntimeFrameDelayMs = (env: RuntimeReplica): number => {
  const periodMs = getRuntimeFramePeriodMs(env);
  const lastFrameStartedAt = ensureRuntimeInfrastructure(env).lastFrameStartedAt;
  if (periodMs <= 0 || lastFrameStartedAt === undefined) return 0;
  return Math.max(0, Math.ceil(periodMs - (getPerfMs() - lastFrameStartedAt)));
};

export const isRuntimeFrameReady = (env: RuntimeReplica): boolean => getRemainingRuntimeFrameDelayMs(env) === 0;
