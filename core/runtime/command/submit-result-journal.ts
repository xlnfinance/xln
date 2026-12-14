import { normalizeSubmitId } from './submit-identity';
import type { EntityReplica } from '../../entity/types';
import type { JTx } from '../../types/jurisdiction-runtime';
import type { RuntimeReplica } from '../types';

export type SubmitAttemptJTx = JTx & Readonly<{
  entityId: string;
  data: {
    signerId?: string | undefined;
    runtimeSubmitAttempt?: { attemptId: string } | undefined;
  };
}>;

export type PendingSubmitAttempt<T extends SubmitAttemptJTx> = Readonly<{
  jurisdictionName: string;
  jTx: T;
}>;

export type SubmitResultJournalState = Readonly<{
  lastResultAttemptId?: string;
  lastResultFingerprint?: string;
  resultFingerprints?: Readonly<Record<string, string>>;
  resultFingerprintOrder?: readonly string[];
}>;

export type SubmitJournalErrorCodes = Readonly<{
  fingerprintMissing: string;
  recordedConflict: string;
  orderDuplicate: string;
  orderUnknown: string;
  orderIncomplete: string;
  capacityExceeded: string;
}>;

type AdapterFailureInput = Readonly<{
  category: string;
  code?: string;
  message?: string;
}>;

/** Validates external adapter failure metadata against the recorded result outcome. */
export const assertValidSubmitAdapterFailure = (
  prefix: string,
  outcome: string,
  message: string | undefined,
  failure: AdapterFailureInput | undefined,
): void => {
  if (!failure) return;
  if (failure.category !== 'transient' && failure.category !== 'terminal') {
    throw new Error(`${prefix}_CATEGORY_INVALID:${String(failure.category)}`);
  }
  if (!String(failure.code ?? '').trim()) throw new Error(`${prefix}_CODE_MISSING`);
  if (!String(failure.message ?? '').trim()) throw new Error(`${prefix}_MESSAGE_MISSING`);
  if (failure.message !== message) throw new Error(`${prefix}_MESSAGE_MISMATCH`);
  const expected = failure.category === 'transient' ? 'transientFailure' : 'terminalFailure';
  if (outcome !== expected) throw new Error(`${prefix}_OUTCOME_MISMATCH:${failure.category}:${outcome}`);
};

/** Finds the unique pending committed J-outbox entry matching an attempt ID. */
export const findPendingSubmitJTx = <T extends SubmitAttemptJTx>(
  env: RuntimeReplica,
  attemptId: string,
  isTarget: (jTx: JTx) => jTx is T,
  duplicateCode: string,
): PendingSubmitAttempt<T> | null => {
  const matches: PendingSubmitAttempt<T>[] = [];
  for (const input of env.infrastructure?.pendingCommittedJOutbox ?? []) {
    for (const jTx of input.jTxs) {
      if (isTarget(jTx) && jTx.data.runtimeSubmitAttempt?.attemptId === attemptId) {
        matches.push({ jurisdictionName: input.jurisdictionName, jTx });
      }
    }
  }
  if (matches.length > 1) throw new Error(`${duplicateCode}:${attemptId}`);
  return matches[0] ?? null;
};

/** Removes matching submitted attempt entries from the pending J-outbox queue. */
export const removePendingSubmitJTx = <T extends SubmitAttemptJTx>(
  env: RuntimeReplica,
  attemptId: string,
  isTarget: (jTx: JTx) => jTx is T,
): void => {
  const pending = env.infrastructure?.pendingCommittedJOutbox ?? [];
  const remaining = pending.flatMap((input) => {
    const jTxs = input.jTxs.filter((jTx) => !(isTarget(jTx) && jTx.data.runtimeSubmitAttempt?.attemptId === attemptId));
    return jTxs.length > 0 ? [{ jurisdictionName: input.jurisdictionName, jTxs }] : [];
  });
  if (env.infrastructure) env.infrastructure.pendingCommittedJOutbox = remaining;
};

/** Looks up the recorded result fingerprint for an attempt across all local replicas. */
export const findRecordedSubmitFingerprint = (
  env: RuntimeReplica,
  attemptId: string,
  readLocal: (replica: EntityReplica) => SubmitResultJournalState | undefined,
  codes: Pick<SubmitJournalErrorCodes, 'fingerprintMissing' | 'recordedConflict'>,
): string | null => {
  let found: string | null = null;
  for (const replica of env.state.eReplicas.values()) {
    const local = readLocal(replica);
    if (!local) continue;
    const fingerprints = local.resultFingerprints ?? {};
    const journal = Object.prototype.hasOwnProperty.call(fingerprints, attemptId)
      ? fingerprints[attemptId]
      : undefined;
    const last = local.lastResultAttemptId === attemptId ? local.lastResultFingerprint : undefined;
    if (local.lastResultAttemptId === attemptId && !last) {
      throw new Error(`${codes.fingerprintMissing}:${attemptId}`);
    }
    if (journal !== undefined && last !== undefined && journal !== last) {
      throw new Error(`${codes.recordedConflict}:${attemptId}`);
    }
    const fingerprint = journal ?? last;
    if (fingerprint === undefined) continue;
    if (found !== null && found !== fingerprint) throw new Error(`${codes.recordedConflict}:${attemptId}`);
    found = fingerprint;
  }
  return found;
};

const activePendingSubmitAttemptIds = <T extends SubmitAttemptJTx>(
  env: RuntimeReplica,
  replica: EntityReplica,
  isTarget: (jTx: JTx) => jTx is T,
): Set<string> => {
  const active = new Set<string>();
  const targetEntity = normalizeSubmitId(replica.entityId);
  const targetSigner = normalizeSubmitId(replica.signerId);
  for (const input of env.infrastructure?.pendingCommittedJOutbox ?? []) {
    for (const jTx of input.jTxs) {
      if (
        isTarget(jTx) &&
        normalizeSubmitId(jTx.entityId) === targetEntity &&
        normalizeSubmitId(jTx.data.signerId) === targetSigner &&
        jTx.data.runtimeSubmitAttempt
      ) active.add(jTx.data.runtimeSubmitAttempt.attemptId);
    }
  }
  return active;
};

/** Maintains the bounded ordered fingerprint map retained alongside active attempts. */
export const buildBoundedSubmitResultJournal = <T extends SubmitAttemptJTx>(
  env: RuntimeReplica,
  replica: EntityReplica,
  local: SubmitResultJournalState,
  attemptId: string,
  fingerprint: string,
  limit: number,
  isTarget: (jTx: JTx) => jTx is T,
  codes: SubmitJournalErrorCodes,
): { resultFingerprints: Record<string, string>; resultFingerprintOrder: string[] } => {
  const existing = local.resultFingerprints ?? {};
  const order = local.resultFingerprintOrder ?? Object.keys(existing);
  const seen = new Set<string>();
  for (const id of order) {
    if (seen.has(id)) throw new Error(`${codes.orderDuplicate}:${id}`);
    if (!Object.prototype.hasOwnProperty.call(existing, id)) throw new Error(`${codes.orderUnknown}:${id}`);
    seen.add(id);
  }
  if (seen.size !== Object.keys(existing).length) throw new Error(codes.orderIncomplete);

  const nextOrder = [...order.filter((id) => id !== attemptId), attemptId];
  const retained = activePendingSubmitAttemptIds(env, replica, isTarget);
  if (retained.size > limit) throw new Error(`${codes.capacityExceeded}:${retained.size}`);
  for (let index = nextOrder.length - 1; index >= 0 && retained.size < limit; index -= 1) {
    const entryId = nextOrder[index];
    if (entryId) retained.add(entryId);
  }
  const resultFingerprintOrder = nextOrder.filter((id) => retained.has(id));
  const all: Record<string, string> = { ...existing, [attemptId]: fingerprint };
  const resultFingerprints = Object.fromEntries(resultFingerprintOrder.map((id) => {
    const value = all[id];
    if (value === undefined) throw new Error(`${codes.fingerprintMissing}:${id}`);
    return [id, value];
  }));
  return { resultFingerprints, resultFingerprintOrder };
};
