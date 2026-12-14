import { normalizeSubmitId, truncateSubmitFailureMessage } from '../command/submit-identity';
import { safeStringify } from '../../protocol/serialization';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { EntityRegistryActionSubmitState } from '../../types/entity-registry-actions';
import {
  type ActionJTx,
  buildEntityRegistryActionAttemptId,
  findEntityRegistryActionReplica,
  isEntityRegistryActionJTx,
} from './entity-registry-action-submit-state';
import { markLocalEntityRegistryActionRuntimeTx } from './entity-registry-action-submit-auth';

type RecordActionResultTx = Extract<RuntimeTx, { type: 'recordEntityRegistryActionSubmitResult' }>;
type PendingActionAttempt = { jurisdictionName: string; jTx: ActionJTx };

const ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_LIMIT = 256;
const MAX_UINT256 = (1n << 256n) - 1n;

const assertValidAdapterFailure = (data: RecordActionResultTx['data']): void => {
  const failure = data.adapterFailure;
  if (!failure) return;
  if (failure.category !== 'transient' && failure.category !== 'terminal') {
    throw new Error(`ENTITY_REGISTRY_ACTION_ADAPTER_FAILURE_CATEGORY_INVALID:${String(failure.category)}`);
  }
  if (!String(failure.code ?? '').trim()) throw new Error('ENTITY_REGISTRY_ACTION_ADAPTER_FAILURE_CODE_MISSING');
  if (!String(failure.message ?? '').trim()) throw new Error('ENTITY_REGISTRY_ACTION_ADAPTER_FAILURE_MESSAGE_MISSING');
  if (failure.message !== data.message) throw new Error('ENTITY_REGISTRY_ACTION_ADAPTER_FAILURE_MESSAGE_MISMATCH');
  const expected = failure.category === 'transient' ? 'transientFailure' : 'terminalFailure';
  if (data.outcome !== expected) {
    throw new Error(`ENTITY_REGISTRY_ACTION_ADAPTER_FAILURE_OUTCOME_MISMATCH:${failure.category}:${data.outcome}`);
  }
};

const assertValidActionResult = (data: RecordActionResultTx['data']): void => {
  if (!normalizeSubmitId(data.entityId)) throw new Error('ENTITY_REGISTRY_ACTION_RESULT_ENTITY_MISSING');
  if (!normalizeSubmitId(data.signerId)) throw new Error('ENTITY_REGISTRY_ACTION_RESULT_SIGNER_MISSING');
  if (!normalizeSubmitId(data.jurisdictionName)) {
    throw new Error('ENTITY_REGISTRY_ACTION_RESULT_JURISDICTION_MISSING');
  }
  if (!/^0x[0-9a-f]{64}$/.test(normalizeSubmitId(data.actionHash))) {
    throw new Error('ENTITY_REGISTRY_ACTION_RESULT_HASH_INVALID');
  }
  if (data.actionNonce <= 0n || data.actionNonce > MAX_UINT256) {
    throw new Error('ENTITY_REGISTRY_ACTION_RESULT_NONCE_INVALID');
  }
  if (!Number.isSafeInteger(data.generation) || data.generation <= 0) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_GENERATION_INVALID:${data.generation}`);
  }
  if (!Number.isSafeInteger(data.attemptNumber) || data.attemptNumber <= 0) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_NUMBER_INVALID:${data.attemptNumber}`);
  }
  if (!Number.isSafeInteger(data.attemptedAt) || data.attemptedAt < 0) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_TIMESTAMP_INVALID:${data.attemptedAt}`);
  }
  if (!['submitted', 'transientFailure', 'terminalFailure', 'reconciled'].includes(data.outcome)) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_OUTCOME_INVALID:${String(data.outcome)}`);
  }
  const expectedAttemptId = buildEntityRegistryActionAttemptId({
    jurisdictionName: data.jurisdictionName,
    entityId: data.entityId,
    signerId: data.signerId,
    actionHash: data.actionHash,
    actionNonce: data.actionNonce,
    generation: data.generation,
    attemptNumber: data.attemptNumber,
  });
  if (data.attemptId !== expectedAttemptId) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_ID_MISMATCH:${data.attemptId}:${expectedAttemptId}`);
  }
  assertValidAdapterFailure(data);
};

const findPendingAttempt = (env: RuntimeReplica, attemptId: string): PendingActionAttempt | null => {
  const matches: PendingActionAttempt[] = [];
  for (const input of env.infrastructure?.pendingCommittedJOutbox ?? []) {
    for (const jTx of input.jTxs) {
      if (
        isEntityRegistryActionJTx(jTx) &&
        jTx.data.runtimeSubmitAttempt?.attemptId === attemptId
      ) matches.push({ jurisdictionName: input.jurisdictionName, jTx });
    }
  }
  if (matches.length > 1) throw new Error(`ENTITY_REGISTRY_ACTION_PENDING_ATTEMPT_DUPLICATED:${attemptId}`);
  return matches[0] ?? null;
};

const pendingMatchesResult = (
  pending: PendingActionAttempt,
  data: RecordActionResultTx['data'],
): boolean => {
  const attempt = pending.jTx.data.runtimeSubmitAttempt;
  const intent = pending.jTx.data.intent;
  return Boolean(
    attempt &&
    normalizeSubmitId(pending.jurisdictionName) === normalizeSubmitId(data.jurisdictionName) &&
    normalizeSubmitId(pending.jTx.entityId) === normalizeSubmitId(data.entityId) &&
    normalizeSubmitId(pending.jTx.data.signerId) === normalizeSubmitId(data.signerId) &&
    normalizeSubmitId(intent.actionHash) === normalizeSubmitId(data.actionHash) &&
    intent.actionNonce === data.actionNonce &&
    intent.generation === data.generation &&
    attempt.attemptId === data.attemptId &&
    attempt.attemptNumber === data.attemptNumber &&
    attempt.attemptedAt === data.attemptedAt
  );
};

const findRecordedFingerprint = (env: RuntimeReplica, attemptId: string): string | null => {
  let found: string | null = null;
  for (const replica of env.state.eReplicas.values()) {
    const local = replica.entityRegistryActionSubmitState;
    if (!local) continue;
    const journal = local.resultFingerprints?.[attemptId];
    const last = local.lastResultAttemptId === attemptId ? local.lastResultFingerprint : undefined;
    if (local.lastResultAttemptId === attemptId && !last) {
      throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_MISSING:${attemptId}`);
    }
    if (journal !== undefined && last !== undefined && journal !== last) {
      throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_RECORDED_CONFLICT:${attemptId}`);
    }
    const fingerprint = journal ?? last;
    if (fingerprint === undefined) continue;
    if (found !== null && found !== fingerprint) {
      throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_RECORDED_CONFLICT:${attemptId}`);
    }
    found = fingerprint;
  }
  return found;
};

const removePendingEntityRegistryActionAttempt = (env: RuntimeReplica, attemptId: string): void => {
  const remaining = (env.infrastructure?.pendingCommittedJOutbox ?? []).flatMap((input) => {
    const jTxs = input.jTxs.filter((jTx) => !(
      isEntityRegistryActionJTx(jTx) &&
      jTx.data.runtimeSubmitAttempt?.attemptId === attemptId
    ));
    return jTxs.length > 0 ? [{ jurisdictionName: input.jurisdictionName, jTxs }] : [];
  });
  if (env.infrastructure) env.infrastructure.pendingCommittedJOutbox = remaining;
};

const activePendingAttemptIds = (env: RuntimeReplica, replica: EntityReplica): Set<string> => {
  const active = new Set<string>();
  for (const input of env.infrastructure?.pendingCommittedJOutbox ?? []) {
    for (const jTx of input.jTxs) {
      if (
        isEntityRegistryActionJTx(jTx) &&
        normalizeSubmitId(jTx.entityId) === normalizeSubmitId(replica.entityId) &&
        normalizeSubmitId(jTx.data.signerId) === normalizeSubmitId(replica.signerId) &&
        jTx.data.runtimeSubmitAttempt
      ) active.add(jTx.data.runtimeSubmitAttempt.attemptId);
    }
  }
  return active;
};

const buildResultJournal = (
  env: RuntimeReplica,
  replica: EntityReplica,
  attemptId: string,
  fingerprint: string,
): Pick<EntityRegistryActionSubmitState, 'resultFingerprints' | 'resultFingerprintOrder'> => {
  const local = replica.entityRegistryActionSubmitState;
  if (!local) throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_MISMATCH:${attemptId}`);
  const existing = local.resultFingerprints ?? {};
  const order = local.resultFingerprintOrder ?? Object.keys(existing);
  if (new Set(order).size !== order.length) throw new Error('ENTITY_REGISTRY_ACTION_RESULT_JOURNAL_ORDER_DUPLICATE');
  if (order.some((id) => existing[id] === undefined) || order.length !== Object.keys(existing).length) {
    throw new Error('ENTITY_REGISTRY_ACTION_RESULT_JOURNAL_ORDER_INVALID');
  }
  const nextOrder = [...order.filter((id) => id !== attemptId), attemptId];
  const retained = activePendingAttemptIds(env, replica);
  if (retained.size > ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_LIMIT) {
    throw new Error(`ENTITY_REGISTRY_ACTION_ACTIVE_ATTEMPT_CAPACITY_EXCEEDED:${retained.size}`);
  }
  for (let index = nextOrder.length - 1; index >= 0 && retained.size < ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_LIMIT; index -= 1) {
    const entryId = nextOrder[index];
    if (entryId) retained.add(entryId);
  }
  const resultFingerprintOrder = nextOrder.filter((id) => retained.has(id));
  const all: Record<string, string> = { ...existing, [attemptId]: fingerprint };
  return {
    resultFingerprintOrder,
    resultFingerprints: Object.fromEntries(resultFingerprintOrder.map((id) => {
      const value = all[id];
      if (value === undefined) throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_MISSING:${id}`);
      return [id, value];
    })),
  };
};

export const makeEntityRegistryActionResultRuntimeTx = (
  jTx: ActionJTx,
  jurisdictionName: string,
  outcome: RecordActionResultTx['data']['outcome'],
  extra: {
    message?: string;
    txHash?: string;
    adapterFailure?: RecordActionResultTx['data']['adapterFailure'];
  } = {},
): RecordActionResultTx => {
  const attempt = jTx.data.runtimeSubmitAttempt;
  if (!attempt) throw new Error('ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_METADATA_MISSING');
  const message = extra.message ? truncateSubmitFailureMessage(extra.message) : undefined;
  const adapterFailure = extra.adapterFailure ? {
    ...structuredClone(extra.adapterFailure),
    message: truncateSubmitFailureMessage(extra.adapterFailure.message),
  } : undefined;
  return markLocalEntityRegistryActionRuntimeTx({
    type: 'recordEntityRegistryActionSubmitResult',
    data: {
      entityId: jTx.entityId,
      signerId: normalizeSubmitId(jTx.data.signerId),
      jurisdictionName,
      actionHash: jTx.data.intent.actionHash,
      actionNonce: jTx.data.intent.actionNonce,
      generation: jTx.data.intent.generation,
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

export const applyRecordEntityRegistryActionResultRuntimeTx = (
  env: RuntimeReplica,
  tx: RecordActionResultTx,
): void => {
  assertValidActionResult(tx.data);
  const fingerprint = safeStringify(tx.data);
  const pending = findPendingAttempt(env, tx.data.attemptId);
  if (pending && !pendingMatchesResult(pending, tx.data)) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_PENDING_CONFLICT:${tx.data.attemptId}`);
  }
  const recorded = findRecordedFingerprint(env, tx.data.attemptId);
  if (recorded !== null) {
    if (recorded !== fingerprint) throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_DUPLICATE_CONFLICT:${tx.data.attemptId}`);
    return;
  }
  const replica = findEntityRegistryActionReplica(env, tx.data.entityId, tx.data.signerId);
  if (!replica) throw new Error(`ENTITY_REGISTRY_ACTION_LOCAL_REPLICA_MISSING:${tx.data.entityId}:${tx.data.signerId}`);
  const consensusPending = replica.state.entityRegistryActionState?.pending;
  const local = replica.entityRegistryActionSubmitState;
  const matchesConsensus = Boolean(
    consensusPending &&
    normalizeSubmitId(consensusPending.actionHash) === normalizeSubmitId(tx.data.actionHash) &&
    consensusPending.actionNonce === tx.data.actionNonce &&
    consensusPending.generation === tx.data.generation
  );
  const matchesLocal = Boolean(
    local &&
    normalizeSubmitId(local.actionHash) === normalizeSubmitId(tx.data.actionHash) &&
    local.actionNonce === tx.data.actionNonce &&
    local.generation === tx.data.generation
  );
  if (!matchesConsensus || (matchesLocal && local && tx.data.attemptNumber < local.submitAttempts)) {
    if (pending) removePendingEntityRegistryActionAttempt(env, tx.data.attemptId);
    return;
  }
  if (
    !local ||
    !matchesLocal ||
    local.submitAttempts !== tx.data.attemptNumber ||
    local.lastSubmittedAt !== tx.data.attemptedAt
  ) throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_MISMATCH:${tx.data.attemptId}`);
  if (!pending) throw new Error(`ENTITY_REGISTRY_ACTION_PENDING_ATTEMPT_MISSING:${tx.data.attemptId}`);
  const journal = buildResultJournal(env, replica, tx.data.attemptId, fingerprint);
  const next: EntityRegistryActionSubmitState = {
    ...local,
    lastResultAttemptId: tx.data.attemptId,
    lastResultAt: env.state.timestamp,
    lastResultOutcome: tx.data.outcome,
    lastResultFingerprint: fingerprint,
    ...journal,
  };
  if (tx.data.outcome === 'submitted' || tx.data.outcome === 'reconciled') {
    if (tx.data.txHash) next.txHash = tx.data.txHash;
    delete next.lastFailure;
  } else {
    const failure = {
      message: String(tx.data.message ?? 'unknown'),
      failedAt: env.state.timestamp,
      ...(tx.data.adapterFailure ? { adapterFailure: structuredClone(tx.data.adapterFailure) } : {}),
    };
    next.lastFailure = failure;
    if (tx.data.outcome === 'terminalFailure') next.terminalFailure = failure;
  }
  removePendingEntityRegistryActionAttempt(env, tx.data.attemptId);
  replica.entityRegistryActionSubmitState = next;
};
