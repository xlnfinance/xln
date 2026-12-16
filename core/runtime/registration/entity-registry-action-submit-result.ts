import { normalizeSubmitId, truncateSubmitFailureMessage } from '../command/submit-identity';
import { safeStringify } from '../../protocol/serialization';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { EntityRegistryActionSubmitState } from '../../types/entity-registry-actions';
import {
  assertValidSubmitAdapterFailure,
  buildBoundedSubmitResultJournal,
  findPendingSubmitJTx,
  findRecordedSubmitFingerprint,
  removePendingSubmitJTx,
} from '../command/submit-result-journal';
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
const ACTION_JOURNAL_CODES = {
  fingerprintMissing: 'ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_MISSING',
  recordedConflict: 'ENTITY_REGISTRY_ACTION_RESULT_RECORDED_CONFLICT',
  orderDuplicate: 'ENTITY_REGISTRY_ACTION_RESULT_JOURNAL_ORDER_DUPLICATE',
  orderUnknown: 'ENTITY_REGISTRY_ACTION_RESULT_JOURNAL_ORDER_INVALID',
  orderIncomplete: 'ENTITY_REGISTRY_ACTION_RESULT_JOURNAL_ORDER_INVALID',
  capacityExceeded: 'ENTITY_REGISTRY_ACTION_ACTIVE_ATTEMPT_CAPACITY_EXCEEDED',
} as const;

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
  if (!['submitted', 'eventBarrier', 'transientFailure', 'terminalFailure', 'reconciled'].includes(data.outcome)) {
    throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_OUTCOME_INVALID:${String(data.outcome)}`);
  }
  if (data.outcome === 'eventBarrier' && (data.txHash !== undefined || data.adapterFailure !== undefined)) {
    throw new Error('ENTITY_REGISTRY_ACTION_BARRIER_SUBMIT_EVIDENCE');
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
  assertValidSubmitAdapterFailure(
    'ENTITY_REGISTRY_ACTION_ADAPTER_FAILURE',
    data.outcome,
    data.message,
    data.adapterFailure,
  );
};

const findPendingAttempt = (env: RuntimeReplica, attemptId: string): PendingActionAttempt | null =>
  findPendingSubmitJTx(env, attemptId, isEntityRegistryActionJTx, 'ENTITY_REGISTRY_ACTION_PENDING_ATTEMPT_DUPLICATED');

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

const findRecordedFingerprint = (env: RuntimeReplica, attemptId: string): string | null =>
  findRecordedSubmitFingerprint(env, attemptId, (replica) => replica.entityRegistryActionSubmitState, ACTION_JOURNAL_CODES);

const removePendingEntityRegistryActionAttempt = (env: RuntimeReplica, attemptId: string): void =>
  removePendingSubmitJTx(env, attemptId, isEntityRegistryActionJTx);

const buildResultJournal = (
  env: RuntimeReplica,
  replica: EntityReplica,
  attemptId: string,
  fingerprint: string,
): Pick<EntityRegistryActionSubmitState, 'resultFingerprints' | 'resultFingerprintOrder'> => {
  const local = replica.entityRegistryActionSubmitState;
  if (!local) throw new Error(`ENTITY_REGISTRY_ACTION_RESULT_ATTEMPT_MISMATCH:${attemptId}`);
  return buildBoundedSubmitResultJournal(
    env,
    replica,
    local,
    attemptId,
    fingerprint,
    ENTITY_REGISTRY_ACTION_RESULT_FINGERPRINT_LIMIT,
    isEntityRegistryActionJTx,
    ACTION_JOURNAL_CODES,
  );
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
  if (tx.data.outcome === 'submitted' || tx.data.outcome === 'reconciled' || tx.data.outcome === 'eventBarrier') {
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
