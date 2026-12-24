import { findSubmitReplica, normalizeSubmitId, truncateSubmitFailureMessage } from '../command/submit-identity';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { JInput } from '../../jurisdiction/machine/input';
import type { JTx } from '../../types/jurisdiction-runtime';
import { keccak256, toUtf8Bytes } from 'ethers';
import { needsAnotherDevice } from '../../jurisdiction/adapter/operations/backlog-drain-status';
import { batchOpCount, cloneJBatch } from '../../jurisdiction/machine/batch';
import { safeStringify } from '../../protocol/serialization';
import { getWallClockMs } from '../../support/time';
import { silentEntityIds, touchesSilentEntity } from '../replica/lifecycle';
import {
  ENTITY_J_SUBMIT_RETRY_MS,
  isEntityActiveLeader,
} from '../../entity/consensus/leader';
import {
  isEntityRegistryActionJTx,
  requireCanonicalEntityRegistryActionAttempt,
  type ActionJTx,
} from '../registration/entity-registry-action-submit-state';
import { markLocalEntityRegistryActionRuntimeTx } from '../registration/entity-registry-action-submit-auth';
import {
  governanceAttemptIsDue,
  isGovernanceJTx,
  materializeInitialGovernanceAttempt,
  requireCanonicalGovernanceAttempt,
  type GovernanceJTx,
} from '../registration/governance-submit-state';

type RetryJSubmitTx = Extract<RuntimeTx, { type: 'retryJSubmit' }>;
type RecordJSubmitResultTx = Extract<RuntimeTx, { type: 'recordJSubmitResult' }>;
type BatchJTx = Extract<JTx, { type: 'batch' }>;
type DurableAttempt =
  | NonNullable<BatchJTx['data']['runtimeSubmitAttempt']>
  | NonNullable<ActionJTx['data']['runtimeSubmitAttempt']>
  | NonNullable<GovernanceJTx['data']['runtimeSubmitAttempt']>;

/**
 * The j-catchup fence opens once every Entity that this device can finalize alone has done so.
 * A board that needs another device cannot promise that, and waiting for it would keep the whole
 * wallet closed. The fence then stays up for that board only: chain submissions it has already
 * committed wait until it finalizes the history that was known when the wallet opened. History
 * that arrives later does not extend the wait, or a stranger's deposits could hold back a dispute.
 */
export const collectBoardsBehindChain = (env: RuntimeReplica): Map<string, number> => {
  const behind = new Map<string, number>();
  for (const replica of env.state.eReplicas.values()) {
    const { entityId, jHistory, state } = replica;
    if (!jHistory || !needsAnotherDevice(env, replica)) continue;
    let due = 0;
    for (const height of jHistory.eventBlocks.keys()) {
      if (height > state.lastFinalizedJHeight && height <= jHistory.scannedThroughHeight) due = Math.max(due, height);
    }
    if (due > 0) behind.set(entityId.toLowerCase(), Math.max(due, behind.get(entityId.toLowerCase()) ?? 0));
  }
  return behind;
};

export const isBoardInputFenced = (env: RuntimeReplica, { jTxs }: JInput): boolean => {
  if (touchesSilentEntity(silentEntityIds(env), jTxs)) return true;
  const behind = env.infrastructure?.boardsBehindChain;
  if (!behind?.size) return false;
  return jTxs.some(({ entityId }) => {
    const id = entityId.toLowerCase();
    const knownHeight = behind.get(id);
    return knownHeight !== undefined && ![...env.state.eReplicas.values()].some(replica =>
      replica.entityId.toLowerCase() === id && replica.state.lastFinalizedJHeight >= knownHeight);
  });
};

const LOCAL_J_SUBMIT_RUNTIME_TX = Symbol.for('xln.runtime.j-submit.local');

type JSubmitAttemptIdentity = {
  jurisdictionName: string;
  entityId: string;
  signerId: string;
  entityNonce: number;
  batchGeneration: number;
  batchHash: string;
  attemptNumber: number;
};

export type JSubmitBatchIdentity = Omit<JSubmitAttemptIdentity, 'attemptNumber'>;

/**
 * Validator-local attempt counters restart at one when leadership moves. The
 * signer and jurisdiction domains are therefore mandatory: entity+batch alone
 * lets a new leader collide with an old leader's already-recorded result. The
 * broadcast generation also separates an abort+rebuild that intentionally
 * repeats the same on-chain nonce and batch hash.
 */
export const buildJSubmitAttemptId = (identity: JSubmitAttemptIdentity): string => {
  const jurisdictionName = normalizeSubmitId(identity.jurisdictionName);
  const entityId = normalizeSubmitId(identity.entityId);
  const signerId = normalizeSubmitId(identity.signerId);
  const batchHash = normalizeSubmitId(identity.batchHash);
  if (!jurisdictionName) throw new Error('J_SUBMIT_ATTEMPT_JURISDICTION_MISSING');
  if (!entityId) throw new Error('J_SUBMIT_ATTEMPT_ENTITY_MISSING');
  if (!signerId) throw new Error('J_SUBMIT_ATTEMPT_SIGNER_MISSING');
  if (!batchHash) throw new Error('J_SUBMIT_ATTEMPT_BATCH_HASH_MISSING');
  if (!Number.isSafeInteger(identity.entityNonce) || identity.entityNonce < 0) {
    throw new Error(`J_SUBMIT_ATTEMPT_ENTITY_NONCE_INVALID:${identity.entityNonce}`);
  }
  if (!Number.isSafeInteger(identity.batchGeneration) || identity.batchGeneration <= 0) {
    throw new Error(`J_SUBMIT_ATTEMPT_BATCH_GENERATION_INVALID:${identity.batchGeneration}`);
  }
  if (!Number.isSafeInteger(identity.attemptNumber) || identity.attemptNumber <= 0) {
    throw new Error(`J_SUBMIT_ATTEMPT_NUMBER_INVALID:${identity.attemptNumber}`);
  }
  return keccak256(toUtf8Bytes(safeStringify({
    domain: 'xln/j-submit-attempt/v1',
    jurisdictionName,
    entityId,
    signerId,
    entityNonce: identity.entityNonce,
    batchGeneration: identity.batchGeneration,
    batchHash,
    attemptNumber: identity.attemptNumber,
  }))).toLowerCase();
};

export const isMatchingJSubmitBatch = (
  sent: NonNullable<EntityReplica['state']['jBatchState']>['sentBatch'],
  batchHash: string,
  entityNonce: number,
): boolean => Boolean(
  sent &&
  normalizeSubmitId(sent.batchHash) === normalizeSubmitId(batchHash) &&
  Number(sent.entityNonce) === Number(entityNonce)
);

const attemptOf = (jTx: JTx): DurableAttempt | undefined => {
  if (jTx.type === 'batch') return jTx.data.runtimeSubmitAttempt;
  if (isEntityRegistryActionJTx(jTx)) {
    return jTx.data.runtimeSubmitAttempt;
  }
  if (isGovernanceJTx(jTx)) return jTx.data.runtimeSubmitAttempt;
  return undefined;
};

const requireCanonicalPendingAttempt = (
  jurisdictionName: string,
  jTx: JTx,
): DurableAttempt => {
  const attempt = attemptOf(jTx);
  if (!attempt) throw new Error('J_SUBMIT_PENDING_ATTEMPT_METADATA_MISSING');
  if (isEntityRegistryActionJTx(jTx)) {
    return requireCanonicalEntityRegistryActionAttempt(jurisdictionName, jTx);
  }
  if (isGovernanceJTx(jTx)) return requireCanonicalGovernanceAttempt(jurisdictionName, jTx);
  if (jTx.type !== 'batch') throw new Error('J_SUBMIT_PENDING_ATTEMPT_UNSUPPORTED');
  const batchAttempt = jTx.data.runtimeSubmitAttempt;
  if (!batchAttempt) throw new Error('J_SUBMIT_PENDING_ATTEMPT_METADATA_MISSING');
  const expected = buildJSubmitAttemptId({
    jurisdictionName,
    entityId: jTx.entityId,
    signerId: normalizeSubmitId(jTx.data.signerId),
    entityNonce: Number(jTx.data.entityNonce),
    batchGeneration: batchAttempt.batchGeneration,
    batchHash: String(jTx.data.batchHash || ''),
    attemptNumber: batchAttempt.attemptNumber,
  });
  if (jTx.data.batchGeneration !== batchAttempt.batchGeneration) {
    throw new Error(`J_SUBMIT_PENDING_BATCH_GENERATION_MISMATCH:${String(jTx.data.batchGeneration)}:${batchAttempt.batchGeneration}`);
  }
  if (batchAttempt.attemptId !== expected) {
    throw new Error(`J_SUBMIT_PENDING_ATTEMPT_ID_MISMATCH:${batchAttempt.attemptId}:${expected}`);
  }
  return batchAttempt;
};

const pendingAttemptFingerprint = (jurisdictionName: string, jTx: JTx): string =>
  safeStringify({ jurisdictionName, jTx });

const pendingAttemptFingerprints = (env: RuntimeReplica): Map<string, string> => {
  const fingerprints = new Map<string, string>();
  for (const input of env.infrastructure?.pendingCommittedJOutbox ?? []) {
    for (const jTx of input.jTxs) {
      const attempt = requireCanonicalPendingAttempt(input.jurisdictionName, jTx);
      const fingerprint = pendingAttemptFingerprint(input.jurisdictionName, jTx);
      const previous = fingerprints.get(attempt.attemptId);
      if (previous !== undefined && previous !== fingerprint) {
        throw new Error(`J_SUBMIT_PENDING_ATTEMPT_CONFLICT:${attempt.attemptId}`);
      }
      if (previous !== undefined) {
        throw new Error(`J_SUBMIT_PENDING_ATTEMPT_DUPLICATED:${attempt.attemptId}`);
      }
      fingerprints.set(attempt.attemptId, fingerprint);
    }
  }
  return fingerprints;
};

const matchesJSubmitBatchIdentity = (
  jurisdictionName: string,
  jTx: JTx,
  identity: JSubmitBatchIdentity,
): boolean => Boolean(
  jTx.type === 'batch' &&
  normalizeSubmitId(jurisdictionName) === normalizeSubmitId(identity.jurisdictionName) &&
  normalizeSubmitId(jTx.entityId) === normalizeSubmitId(identity.entityId) &&
  normalizeSubmitId(jTx.data.signerId) === normalizeSubmitId(identity.signerId) &&
  normalizeSubmitId(jTx.data.batchHash) === normalizeSubmitId(identity.batchHash) &&
  Number(jTx.data.entityNonce) === Number(identity.entityNonce) &&
  Number(jTx.data.batchGeneration) === Number(identity.batchGeneration)
);

export const hasPendingCommittedJBatch = (env: RuntimeReplica, identity: JSubmitBatchIdentity): boolean =>
  (env.infrastructure?.pendingCommittedJOutbox ?? []).some((input) => input.jTxs.some((jTx) =>
    matchesJSubmitBatchIdentity(input.jurisdictionName, jTx, identity)
    && !completedJSubmitAttempt(env, jTx)));

export const completedJSubmitAttempt = (env: RuntimeReplica, jTx: JTx): boolean => {
  // Completion belongs to the attempt journal, including unsigned preflight/event
  // barriers and stale outbox copies created before the signed wire was attached.
  if (jTx.type !== 'batch' || !jTx.data.runtimeSubmitAttempt) return false;
  const local = findSubmitReplica(env, jTx.entityId, jTx.data.signerId ?? '')?.jSubmitState;
  const id = jTx.data.runtimeSubmitAttempt.attemptId;
  return local?.lastResultAttemptId === id || Object.prototype.hasOwnProperty.call(local?.resultFingerprints ?? {}, id);
};

/** An unsigned attempt whose preparation task is running: that task owns its result. */
export const hasInFlightJPreparation = (env: RuntimeReplica, tx: JTx): boolean =>
  tx.type === 'batch' && !tx.data.runtimeSubmitAttempt?.rawTransaction
  && Boolean(env.infrastructure?.jPreparationTasks?.has(tx.data.runtimeSubmitAttempt?.attemptId ?? ''));

/**
 * Clock for post-commit due checks (governance retries, import backoff). Loop
 * readiness and the I/O it wakes for must read the same one: an empty frame
 * never advances the committed timestamp, so wall-clock readiness against
 * committed-time submission re-ran empty frames until unrelated input arrived.
 */
export const jSubmitDueClockMs = (env: RuntimeReplica): number =>
  env.scenarioMode ? env.state.timestamp : getWallClockMs();

/** Evidence that the chain takes only until a deadline is checked twice per minute, so an idle wallet sees the 120 s fee window. */
export const jSubmitRetryMs = (batch: BatchJTx['data']['batch']): number =>
  batch.counterDisputes.length || batch.revealSecrets.length || batch.hashLadderRegistrations.length
    ? 30_000 : ENTITY_J_SUBMIT_RETRY_MS;

export const hasReadyCommittedJOutbox = (env: RuntimeReplica): boolean => {
  const now = jSubmitDueClockMs(env);
  for (const input of env.infrastructure?.pendingCommittedJOutbox ?? []) {
    if (isBoardInputFenced(env, input)) continue;
    for (const tx of input.jTxs) {
      if (completedJSubmitAttempt(env, tx) || hasInFlightJPreparation(env, tx)) continue;
      if (!isGovernanceJTx(tx) || governanceAttemptIsDue(tx, now)) return true;
    }
  }
  return false;
};

/**
 * A signed batch that a newer one replaced while the chain has not spent its Entity nonce. Its wire still holds a payer
 * nonce at the node, so the successor must take that nonce: behind an underpriced wire it would never be mined.
 */
const isSupersededJBatch = (env: RuntimeReplica, tx: BatchJTx): boolean => {
  const state = findSubmitReplica(env, tx.entityId, tx.data.signerId ?? '')?.state.jBatchState;
  const { batchHash = '', entityNonce = -1 } = tx.data;
  return Boolean(tx.data.runtimeSubmitAttempt?.evmFeeLimits)
    && !isMatchingJSubmitBatch(state?.sentBatch, batchHash, entityNonce)
    && (state?.supersededBatches ?? []).some(batch => isMatchingJSubmitBatch(batch, batchHash, entityNonce));
};

/** Every signed batch that waits for the chain, without the wires that only a successor may replace. */
export const pendingSignedJBatches = (env: RuntimeReplica, input: JInput): BatchJTx[] =>
  input.jTxs.filter((tx): tx is BatchJTx => tx.type === 'batch'
    && Boolean(tx.data.runtimeSubmitAttempt?.rawTransaction) && !isSupersededJBatch(env, tx));

/** The signed wires that compete with this batch for one Entity nonce. The contract runs at most one of them. */
export const supersededJBatchWires = (env: RuntimeReplica, jurisdictionName: string, batch: BatchJTx): string[] =>
  (env.infrastructure?.pendingCommittedJOutbox ?? []).filter(input => input.jurisdictionName === jurisdictionName)
    .flatMap(input => input.jTxs).flatMap(tx => {
      if (tx.type !== 'batch' || normalizeSubmitId(tx.entityId) !== normalizeSubmitId(batch.entityId)
        || tx.data.entityNonce !== batch.data.entityNonce || !isSupersededJBatch(env, tx)) return [];
      const { rawTransaction, competingTransactions } = tx.data.runtimeSubmitAttempt ?? {};
      return rawTransaction ? [...(competingTransactions ?? []), rawTransaction] : [];
    });

const pruneCompletedPreparedAttempts = (env: RuntimeReplica): void => {
  if (!env.infrastructure?.pendingCommittedJOutbox) return;
  env.infrastructure.pendingCommittedJOutbox = env.infrastructure.pendingCommittedJOutbox.flatMap(input => {
    const jTxs = input.jTxs.filter(tx => {
      if (tx.type !== 'batch' || !completedJSubmitAttempt(env, tx)) return true;
      const replica = findSubmitReplica(env, tx.entityId, tx.data.signerId ?? '');
      return isSupersededJBatch(env, tx) || Boolean(replica?.state.jBatchState?.sentBatch
        && isMatchingJSubmitBatch(replica.state.jBatchState.sentBatch, tx.data.batchHash ?? '', tx.data.entityNonce ?? -1));
    });
    return jTxs.length ? [{ ...input, jTxs }] : [];
  });
};

export const getMatchingJSubmitState = (replica: EntityReplica) => {
  const sent = replica.state.jBatchState?.sentBatch;
  const local = replica.jSubmitState;
  if (
    !sent ||
    !local ||
    !isMatchingJSubmitBatch(sent, local.batchHash, local.entityNonce) ||
    local.batchGeneration !== replica.state.jBatchState?.broadcastCount
  ) return null;
  return local;
};

export const markLocalJSubmitRuntimeTx = <T extends RetryJSubmitTx | RecordJSubmitResultTx | Extract<RuntimeTx, { type: 'recordJPreparedTransaction' | 'replaceJPreparedTransaction' }>>(tx: T): T => {
  Object.defineProperty(tx, LOCAL_J_SUBMIT_RUNTIME_TX, { value: true, enumerable: false });
  return tx;
};

export const assertJSubmitRuntimeTxAuthorized = (runtimeTx: RuntimeTx, replay: boolean): void => {
  if (runtimeTx.type !== 'retryJSubmit' && runtimeTx.type !== 'recordJSubmitResult' && runtimeTx.type !== 'recordJPreparedTransaction' && runtimeTx.type !== 'replaceJPreparedTransaction') return;
  if (replay || (runtimeTx as RuntimeTx & { [LOCAL_J_SUBMIT_RUNTIME_TX]?: boolean })[LOCAL_J_SUBMIT_RUNTIME_TX]) return;
  throw new Error('J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
};

export const registerPendingCommittedJOutbox = (env: RuntimeReplica, additions: JInput[]): void => {
  pruneCompletedPreparedAttempts(env);
  if (additions.length === 0) return;
  if (!env.infrastructure) env.infrastructure = {};
  const existing = env.infrastructure.pendingCommittedJOutbox ?? [];
  const known = pendingAttemptFingerprints(env);
  const accepted: JInput[] = [];
  for (const input of additions) {
    const jTxs = input.jTxs.filter((jTx) => {
      const attempt = requireCanonicalPendingAttempt(input.jurisdictionName, jTx);
      const fingerprint = pendingAttemptFingerprint(input.jurisdictionName, jTx);
      const previous = known.get(attempt.attemptId);
      if (previous !== undefined) {
        if (previous !== fingerprint) {
          throw new Error(`J_SUBMIT_PENDING_ATTEMPT_CONFLICT:${attempt.attemptId}`);
        }
        return false;
      }
      known.set(attempt.attemptId, fingerprint);
      return true;
    });
    if (jTxs.length > 0) accepted.push({ jurisdictionName: input.jurisdictionName, jTxs });
  }
  env.infrastructure.pendingCommittedJOutbox = [...existing, ...accepted];
};

/** Transfer the entire competing-wire set, including explicit rebroadcast generations. */
const takePendingJAttemptWire = (env: RuntimeReplica, tx: RetryJSubmitTx): Partial<NonNullable<BatchJTx['data']['runtimeSubmitAttempt']>> => {
  let wire: Partial<NonNullable<BatchJTx['data']['runtimeSubmitAttempt']>> = {};
  let matched = false;
  if (!env.infrastructure?.pendingCommittedJOutbox) return wire;
  env.infrastructure.pendingCommittedJOutbox = env.infrastructure.pendingCommittedJOutbox.flatMap(input => {
    const jTxs = input.jTxs.filter(pending => {
      if (input.jurisdictionName !== tx.data.jurisdictionName || pending.type !== 'batch'
        || normalizeSubmitId(pending.entityId) !== normalizeSubmitId(tx.data.entityId)
        || normalizeSubmitId(pending.data.signerId) !== normalizeSubmitId(tx.data.signerId)
        || normalizeSubmitId(pending.data.batchHash) !== normalizeSubmitId(tx.data.batchHash)
        || pending.data.entityNonce !== tx.data.entityNonce || !pending.data.runtimeSubmitAttempt
        || (!completedJSubmitAttempt(env, pending) && pending.data.batchGeneration === tx.data.batchGeneration)) return true;
      if (matched) throw new Error(`J_SUBMIT_PENDING_ATTEMPT_DUPLICATED:${pending.data.runtimeSubmitAttempt.attemptId}`);
      matched = true;
      const { rawTransaction, competingTransactions, feeBumpedAt, requestedGasBumpBps, evmFeeLimits } = pending.data.runtimeSubmitAttempt;
      if (rawTransaction) wire = { rawTransaction, ...(evmFeeLimits ? { evmFeeLimits: { ...evmFeeLimits } } : {}), ...(competingTransactions ? { competingTransactions } : {}),
        feeBumpedAt: feeBumpedAt ?? pending.data.runtimeSubmitAttempt.attemptedAt, requestedGasBumpBps: pending.data.batchGeneration === tx.data.batchGeneration ? (requestedGasBumpBps ?? 0) : 0 };
      return false;
    });
    return jTxs.length ? [{ ...input, jTxs }] : [];
  });
  return wire;
};

export const applyRetryJSubmitRuntimeTx = (env: RuntimeReplica, tx: RetryJSubmitTx): JInput[] => {
  const replica = findSubmitReplica(env, tx.data.entityId, tx.data.signerId);
  if (!replica) throw new Error(`J_SUBMIT_LOCAL_REPLICA_MISSING:${tx.data.entityId}:${tx.data.signerId}`);
  if (!isEntityActiveLeader(replica)) throw new Error(`J_SUBMIT_NOT_ACTIVE_LEADER:${tx.data.signerId}`);
  const sent = replica.state.jBatchState?.sentBatch;
  if (
    !sent ||
    !isMatchingJSubmitBatch(sent, tx.data.batchHash, tx.data.entityNonce) ||
    tx.data.batchGeneration !== replica.state.jBatchState?.broadcastCount
  ) {
    // Runtime retry intents are durable scheduling hints. An authenticated
    // JEvent may retire or replace the sealed batch before this queued hint is
    // applied; the old hint must become a no-op, never resurrect old payload.
    return [];
  }
  // A finalized exact chain event can prove that this nonce was consumed by a
  // different batch after the retry intent was queued. The intent is then a
  // stale scheduling hint, not permission to resurrect an impossible payload.
  if (sent.terminalFailure) return [];
  const previous = getMatchingJSubmitState(replica);
  // Retry intents can be queued before an earlier attempt result is applied.
  // They are replayable scheduling hints, not permission to overlap external
  // writes. Exactly one durable attempt may be outstanding for a batch.
  if (hasPendingCommittedJBatch(env, {
    jurisdictionName: tx.data.jurisdictionName,
    entityId: replica.entityId,
    signerId: replica.signerId,
    batchHash: sent.batchHash,
    entityNonce: sent.entityNonce,
    batchGeneration: tx.data.batchGeneration,
  })) return [];
  if (previous?.terminalFailure || previous?.lastResultOutcome === 'reconciled') return [];
  if (
    previous &&
    previous.lastResultOutcome !== 'eventBarrier' &&
    previous.submitAttempts > 0 &&
    env.state.timestamp < previous.lastSubmittedAt + jSubmitRetryMs(sent.batch)
  ) return [];
  const witness = replica.hankoWitness?.get(sent.batchHash);
  if (!witness || witness.type !== 'jBatch') throw new Error(`J_SUBMIT_HANKO_WITNESS_MISSING:${tx.data.entityId}:${sent.batchHash}`);
  const attemptNumber = (previous?.submitAttempts ?? 0) + 1;
  const attemptId = buildJSubmitAttemptId({
    jurisdictionName: tx.data.jurisdictionName,
    entityId: replica.entityId,
    signerId: replica.signerId,
    entityNonce: sent.entityNonce,
    batchGeneration: tx.data.batchGeneration,
    batchHash: sent.batchHash,
    attemptNumber,
  });
  const wire = takePendingJAttemptWire(env, tx);
  const attemptedAt = env.state.timestamp;
  const recordedResultFingerprints = replica.jSubmitState?.resultFingerprints;
  const recordedResultFingerprintOrder = replica.jSubmitState?.resultFingerprintOrder;
  replica.jSubmitState = {
    jurisdictionName: tx.data.jurisdictionName,
    batchHash: sent.batchHash,
    entityNonce: sent.entityNonce,
    batchGeneration: tx.data.batchGeneration,
    submitAttempts: attemptNumber,
    lastSubmittedAt: attemptedAt,
    ...(previous?.txHash ? { txHash: previous.txHash } : {}),
    ...(previous?.lastFailure ? { lastFailure: structuredClone(previous.lastFailure) } : {}),
    ...(previous?.lastResultAttemptId ? { lastResultAttemptId: previous.lastResultAttemptId } : {}),
    ...(previous?.lastResultAt !== undefined ? { lastResultAt: previous.lastResultAt } : {}),
    ...(previous?.lastResultOutcome ? { lastResultOutcome: previous.lastResultOutcome } : {}),
    ...(previous?.lastResultFingerprint ? { lastResultFingerprint: previous.lastResultFingerprint } : {}),
    ...(recordedResultFingerprints
      ? { resultFingerprints: structuredClone(recordedResultFingerprints) }
      : {}),
    ...(recordedResultFingerprintOrder
      ? { resultFingerprintOrder: [...recordedResultFingerprintOrder] }
      : {}),
  };
  const batchTx: BatchJTx = {
    type: 'batch',
    entityId: replica.entityId,
    data: {
      batch: cloneJBatch(sent.batch),
      batchHash: sent.batchHash,
      encodedBatch: sent.encodedBatch,
      entityNonce: sent.entityNonce,
      batchGeneration: tx.data.batchGeneration,
      hankoSignature: witness.hanko,
      batchSize: batchOpCount(sent.batch),
      signerId: replica.signerId,
      ...(tx.data.feeOverrides ? { feeOverrides: { ...tx.data.feeOverrides } } : {}),
      runtimeSubmitAttempt: {
        attemptId,
        attemptNumber,
        attemptedAt,
        batchGeneration: tx.data.batchGeneration,
        ...wire,
      },
    },
    timestamp: attemptedAt,
  };
  return [{ jurisdictionName: tx.data.jurisdictionName, jTxs: [batchTx] }];
};

export const makeJSubmitResultRuntimeTx = (
  jTx: BatchJTx,
  jurisdictionName: string,
  outcome: RecordJSubmitResultTx['data']['outcome'],
  extra: {
    message?: string;
    txHash?: string;
    adapterFailure?: RecordJSubmitResultTx['data']['adapterFailure'];
  } = {},
): RecordJSubmitResultTx => {
  const attempt = jTx.data.runtimeSubmitAttempt;
  const signerId = normalizeSubmitId(jTx.data.signerId);
  if (!attempt) throw new Error('J_SUBMIT_RESULT_ATTEMPT_METADATA_MISSING');
  if (!signerId) throw new Error('J_SUBMIT_RESULT_SIGNER_MISSING');
  const expectedAttemptId = buildJSubmitAttemptId({
    jurisdictionName,
    entityId: jTx.entityId,
    signerId,
    entityNonce: Number(jTx.data.entityNonce),
    batchGeneration: attempt.batchGeneration,
    batchHash: String(jTx.data.batchHash || ''),
    attemptNumber: attempt.attemptNumber,
  });
  if (attempt.attemptId !== expectedAttemptId) {
    throw new Error(`J_SUBMIT_RESULT_ATTEMPT_ID_MISMATCH:${attempt.attemptId}:${expectedAttemptId}`);
  }
  const message = extra.message ? truncateSubmitFailureMessage(extra.message) : undefined;
  const adapterFailure = extra.adapterFailure
    ? {
        ...structuredClone(extra.adapterFailure),
        message: truncateSubmitFailureMessage(extra.adapterFailure.message),
      }
    : undefined;
  return markLocalJSubmitRuntimeTx({
    type: 'recordJSubmitResult',
    data: {
      entityId: jTx.entityId,
      signerId,
      jurisdictionName,
      batchHash: String(jTx.data.batchHash || ''),
      entityNonce: Number(jTx.data.entityNonce),
      batchGeneration: attempt.batchGeneration,
      attemptId: attempt.attemptId,
      attemptNumber: attempt.attemptNumber,
      attemptedAt: attempt.attemptedAt,
      outcome,
      ...(message ? { message } : {}),
      ...(adapterFailure ? { adapterFailure } : {}),
      ...(extra.txHash ? { txHash: extra.txHash } : {}),
    },
  });
};

/** Permissionless, non-durable J maintenance; see splitJOutboxForDurableSubmit. */
export const isMaintenanceJTx = (
  jTx: JTx,
): jTx is Extract<JTx, { type: 'mint' | 'debtEnforcement' | 'entityRegistryActivateBoard' }> =>
  jTx.type === 'mint' || jTx.type === 'debtEnforcement' || jTx.type === 'entityRegistryActivateBoard';

export const splitJOutboxForDurableSubmit = (
  jOutbox: JInput[],
): { maintenance: JInput[]; durable: JInput[]; retries: RuntimeTx[] } => {
  const maintenance: JInput[] = [];
  const durable: JInput[] = [];
  const retries: RuntimeTx[] = [];
  for (const input of jOutbox) {
    const maintenanceTxs: JTx[] = [];
    const durableTxs: JTx[] = [];
    for (const jTx of input.jTxs) {
      if (isGovernanceJTx(jTx)) {
        durableTxs.push(materializeInitialGovernanceAttempt(input.jurisdictionName, jTx));
      } else if (isEntityRegistryActionJTx(jTx)) {
        if (jTx.data.runtimeSubmitAttempt) {
          requireCanonicalEntityRegistryActionAttempt(input.jurisdictionName, jTx);
          durableTxs.push(jTx);
        } else {
          const signerId = normalizeSubmitId(jTx.data.signerId);
          if (!signerId) throw new Error(`ENTITY_REGISTRY_ACTION_SUBMITTER_MISSING:${jTx.entityId}`);
          if (!jTx.data.hankoSignature) {
            throw new Error(`ENTITY_REGISTRY_ACTION_CONSENSUS_HANKO_MISSING:${jTx.entityId}`);
          }
          retries.push(markLocalEntityRegistryActionRuntimeTx({
            type: 'retryEntityRegistryAction',
            data: {
              entityId: jTx.entityId,
              signerId,
              jurisdictionName: input.jurisdictionName,
              actionHash: jTx.data.intent.actionHash,
              actionNonce: jTx.data.intent.actionNonce,
              generation: jTx.data.intent.generation,
            },
          }));
        }
      } else if (isMaintenanceJTx(jTx)) {
        // These are deliberately not consensus settlement commands:
        // - mint is a local-dev/testnet admin utility and is unavailable on
        //   production chains;
        // - enforceDebts is permissionless monotonic queue maintenance. Every
        //   monetary contract path enforces debt too, so this call is only a
        //   liveness hint and repeating it can only advance valid FIFO debt;
        // - activateBoard is permissionless after the signed proposal delay;
        //   retries cannot change the selected board or bypass its delay.
        // Submit both after WAL, but never replay them as durable financial
        // intents. New JTx kinds must choose an explicit durable design rather
        // than silently entering this maintenance lane.
        maintenanceTxs.push(jTx);
      } else if (jTx.data.runtimeSubmitAttempt) {
        durableTxs.push(jTx);
      } else {
        const signerId = normalizeSubmitId(jTx.data.signerId);
        if (!signerId) throw new Error(`J_SUBMIT_INTENT_SIGNER_MISSING:${jTx.entityId}`);
        const batchGeneration = Number(jTx.data.batchGeneration);
        if (!Number.isSafeInteger(batchGeneration) || batchGeneration <= 0) {
          throw new Error(`J_SUBMIT_INTENT_BATCH_GENERATION_INVALID:${String(jTx.data.batchGeneration)}`);
        }
        retries.push(markLocalJSubmitRuntimeTx({
          type: 'retryJSubmit',
          data: {
            entityId: jTx.entityId,
            signerId,
            jurisdictionName: input.jurisdictionName,
            batchHash: String(jTx.data.batchHash || ''),
            entityNonce: Number(jTx.data.entityNonce),
            batchGeneration,
            ...(jTx.data.feeOverrides ? { feeOverrides: { ...jTx.data.feeOverrides } } : {}),
          },
        }));
      }
    }
    if (maintenanceTxs.length > 0) maintenance.push({ jurisdictionName: input.jurisdictionName, jTxs: maintenanceTxs });
    if (durableTxs.length > 0) durable.push({ jurisdictionName: input.jurisdictionName, jTxs: durableTxs });
  }
  return { maintenance, durable, retries };
};
