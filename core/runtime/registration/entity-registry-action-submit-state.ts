import { normalizeSubmitId } from '../command/submit-identity';
import { keccak256, toUtf8Bytes } from 'ethers';

import { getLocalSignerPrivateKey } from '../../account/crypto';
import { isEntityActiveLeader, ENTITY_J_SUBMIT_RETRY_MS } from '../../entity/consensus/leader';
import {
  assertEntityRegistryActionIntent,
  recomputeEntityRegistryActionHash,
} from '../../entity/entity-registry-action';
import { requireUsableContractAddress } from '../../jurisdiction/machine/contract-address';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../jurisdiction/machine/board-registry';
import {
  getJurisdictionConfigName,
  requireRuntimeJurisdictionConfigByName,
} from '../../jurisdiction/machine/jurisdiction-runtime';
import { safeStringify } from '../../protocol/serialization';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { JInput } from '../../jurisdiction/machine/input';
import type { EntityRegistryActionSubmitState } from '../../types/entity-registry-actions';
import type { JTx } from '../../types/jurisdiction-runtime';

type RetryActionTx = Extract<RuntimeTx, { type: 'retryEntityRegistryAction' }>;
export type ActionJTx =
  | Extract<JTx, { type: 'entityRegistryTransfer' }>
  | Extract<JTx, { type: 'entityRegistryReleaseControlShares' }>
  | Extract<JTx, { type: 'entityRegistryCancelAction' }>;

export const isEntityRegistryActionJTx = (jTx: JTx): jTx is ActionJTx =>
  jTx.type === 'entityRegistryTransfer' ||
  jTx.type === 'entityRegistryReleaseControlShares' ||
  jTx.type === 'entityRegistryCancelAction';

const MAX_UINT256 = (1n << 256n) - 1n;


export type EntityRegistryActionAttemptIdentity = {
  jurisdictionName: string;
  entityId: string;
  signerId: string;
  actionHash: string;
  actionNonce: bigint;
  generation: number;
  attemptNumber: number;
};

export const buildEntityRegistryActionAttemptId = (
  identity: EntityRegistryActionAttemptIdentity,
): string => {
  const jurisdictionName = normalizeSubmitId(identity.jurisdictionName);
  const entityId = normalizeSubmitId(identity.entityId);
  const signerId = normalizeSubmitId(identity.signerId);
  const actionHash = normalizeSubmitId(identity.actionHash);
  if (!jurisdictionName) throw new Error('ENTITY_REGISTRY_ACTION_ATTEMPT_JURISDICTION_MISSING');
  if (!entityId) throw new Error('ENTITY_REGISTRY_ACTION_ATTEMPT_ENTITY_MISSING');
  if (!signerId) throw new Error('ENTITY_REGISTRY_ACTION_ATTEMPT_SIGNER_MISSING');
  if (!/^0x[0-9a-f]{64}$/.test(actionHash)) {
    throw new Error(`ENTITY_REGISTRY_ACTION_ATTEMPT_HASH_INVALID:${actionHash || 'missing'}`);
  }
  if (identity.actionNonce <= 0n || identity.actionNonce > MAX_UINT256) {
    throw new Error('ENTITY_REGISTRY_ACTION_ATTEMPT_NONCE_INVALID');
  }
  if (!Number.isSafeInteger(identity.generation) || identity.generation <= 0) {
    throw new Error(`ENTITY_REGISTRY_ACTION_ATTEMPT_GENERATION_INVALID:${identity.generation}`);
  }
  if (!Number.isSafeInteger(identity.attemptNumber) || identity.attemptNumber <= 0) {
    throw new Error(`ENTITY_REGISTRY_ACTION_ATTEMPT_NUMBER_INVALID:${identity.attemptNumber}`);
  }
  return keccak256(toUtf8Bytes(safeStringify({
    domain: 'xln/entity-registry-action-submit-attempt/v1',
    jurisdictionName,
    entityId,
    signerId,
    actionHash,
    actionNonce: identity.actionNonce,
    generation: identity.generation,
    attemptNumber: identity.attemptNumber,
  }))).toLowerCase();
};

export const requireCanonicalEntityRegistryActionAttempt = (
  jurisdictionName: string,
  jTx: ActionJTx,
): NonNullable<ActionJTx['data']['runtimeSubmitAttempt']> => {
  const attempt = jTx.data.runtimeSubmitAttempt;
  if (!attempt) throw new Error('ENTITY_REGISTRY_ACTION_PENDING_ATTEMPT_METADATA_MISSING');
  const intent = jTx.data.intent;
  const expectedKind = jTx.type === 'entityRegistryTransfer'
    ? 'entityTransferTokens'
    : jTx.type === 'entityRegistryReleaseControlShares'
      ? 'releaseControlShares'
      : 'cancelPendingAction';
  if (intent.payload.kind !== expectedKind) {
    throw new Error(`ENTITY_REGISTRY_ACTION_JTX_KIND_MISMATCH:${jTx.type}:${intent.payload.kind}`);
  }
  if (
    normalizeSubmitId(jTx.entityId) !== normalizeSubmitId(intent.entityId) ||
    intent.actionHash.toLowerCase() !== recomputeEntityRegistryActionHash(intent) ||
    attempt.generation !== intent.generation ||
    attempt.attemptedAt < 0 ||
    !Number.isSafeInteger(attempt.attemptedAt)
  ) throw new Error('ENTITY_REGISTRY_ACTION_PENDING_ATTEMPT_INVALID');
  const expected = buildEntityRegistryActionAttemptId({
    jurisdictionName,
    entityId: jTx.entityId,
    signerId: jTx.data.signerId,
    actionHash: intent.actionHash,
    actionNonce: intent.actionNonce,
    generation: intent.generation,
    attemptNumber: attempt.attemptNumber,
  });
  if (attempt.attemptId !== expected) {
    throw new Error(`ENTITY_REGISTRY_ACTION_PENDING_ATTEMPT_ID_MISMATCH:${attempt.attemptId}:${expected}`);
  }
  return attempt;
};

export const findEntityRegistryActionReplica = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
): EntityReplica | null => {
  const entity = normalizeSubmitId(entityId);
  const signer = normalizeSubmitId(signerId);
  for (const replica of env.state.eReplicas.values()) {
    if (
      normalizeSubmitId(replica.entityId) === entity &&
      normalizeSubmitId(replica.signerId) === signer
    ) return replica;
  }
  return null;
};

const actionAttemptMatchesIdentity = (
  jurisdictionName: string,
  jTx: JTx,
  identity: Omit<EntityRegistryActionAttemptIdentity, 'attemptNumber'>,
): boolean => Boolean(
  isEntityRegistryActionJTx(jTx) &&
  normalizeSubmitId(jurisdictionName) === normalizeSubmitId(identity.jurisdictionName) &&
  normalizeSubmitId(jTx.entityId) === normalizeSubmitId(identity.entityId) &&
  normalizeSubmitId(jTx.data.signerId) === normalizeSubmitId(identity.signerId) &&
  normalizeSubmitId(jTx.data.intent.actionHash) === normalizeSubmitId(identity.actionHash) &&
  jTx.data.intent.actionNonce === identity.actionNonce &&
  jTx.data.intent.generation === identity.generation
);

export const hasPendingCommittedEntityRegistryAction = (
  env: RuntimeReplica,
  identity: Omit<EntityRegistryActionAttemptIdentity, 'attemptNumber'>,
): boolean => (env.infrastructure?.pendingCommittedJOutbox ?? []).some((input) =>
  input.jTxs.some((jTx) => actionAttemptMatchesIdentity(input.jurisdictionName, jTx, identity)));

const requireTrustedPending = (env: RuntimeReplica, replica: EntityReplica) => {
  const pending = replica.state.entityRegistryActionState?.pending;
  if (!pending) throw new Error(`ENTITY_REGISTRY_ACTION_PENDING_MISSING:${replica.entityId}`);
  const configuredName = getJurisdictionConfigName(replica.state.config.jurisdiction);
  if (!configuredName) throw new Error('ENTITY_REGISTRY_ACTION_JURISDICTION_MISSING');
  const jurisdiction = requireRuntimeJurisdictionConfigByName(
    env,
    configuredName,
    replica.state.config.jurisdiction,
  );
  const chainId = Number(jurisdiction.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`ENTITY_REGISTRY_ACTION_CHAIN_ID_INVALID:${String(jurisdiction.chainId)}`);
  }
  const certifiedBoard = resolveObserverCertifiedBoardRecord(
    replica.state,
    getCertifiedBoardNodeStore(env),
    replica.entityId,
  );
  if (!certifiedBoard) {
    throw new Error(`ENTITY_REGISTRY_ACTION_CERTIFIED_BOARD_MISSING:${replica.entityId}`);
  }
  if (pending.boardEpoch !== BigInt(certifiedBoard.boardEpoch)) {
    throw new Error(
      `ENTITY_REGISTRY_ACTION_PENDING_BOARD_EPOCH_STALE:` +
      `${pending.boardEpoch.toString()}:${certifiedBoard.boardEpoch}`,
    );
  }
  assertEntityRegistryActionIntent(pending, {
    chainId,
    entityRegistryAddress: requireUsableContractAddress('entity_registry', jurisdiction.entityRegistryAddress),
    depositoryAddress: requireUsableContractAddress('depository', jurisdiction.depositoryAddress),
    entityId: replica.entityId,
    boardEpoch: certifiedBoard.boardEpoch,
  });
  return { pending, jurisdictionName: jurisdiction.name };
};

export const getMatchingEntityRegistryActionSubmitState = (replica: EntityReplica) => {
  const pending = replica.state.entityRegistryActionState?.pending;
  const local = replica.entityRegistryActionSubmitState;
  if (
    !pending ||
    !local ||
    normalizeSubmitId(local.actionHash) !== normalizeSubmitId(pending.actionHash) ||
    local.actionNonce !== pending.actionNonce ||
    local.generation !== pending.generation
  ) return null;
  return local;
};

// A pre-submit barrier performed no write. Retry once the authenticated event
// has committed, provided the same action and board are still authoritative.
export const entityRegistryActionRetryAt = (
  local: EntityRegistryActionSubmitState,
  identity: RetryActionTx['data'],
): number => {
  const retryAt = local.lastSubmittedAt + ENTITY_J_SUBMIT_RETRY_MS;
  if (local.lastResultOutcome !== 'eventBarrier') return retryAt;
  // Sealing another attempt retains the result journal. Only the exact
  // attempt held behind this barrier may skip the transport backoff.
  const attempt = buildEntityRegistryActionAttemptId({ ...identity, attemptNumber: local.submitAttempts });
  if (local.lastResultAttemptId !== attempt) return retryAt;
  if (local.lastResultAt === undefined) throw new Error('ENTITY_REGISTRY_ACTION_BARRIER_TIME_MISSING');
  return local.lastResultAt;
};

export const applyRetryEntityRegistryActionRuntimeTx = (
  env: RuntimeReplica,
  tx: RetryActionTx,
): JInput[] => {
  const replica = findEntityRegistryActionReplica(env, tx.data.entityId, tx.data.signerId);
  if (!replica) throw new Error(`ENTITY_REGISTRY_ACTION_LOCAL_REPLICA_MISSING:${tx.data.entityId}:${tx.data.signerId}`);
  if (!isEntityActiveLeader(replica)) throw new Error(`ENTITY_REGISTRY_ACTION_NOT_ACTIVE_LEADER:${tx.data.signerId}`);
  // Retry intents are durable scheduling hints built at frame N and applied
  // at N+1: a committed J event (e.g. BoardActivated) can clear or replace the
  // pending action first. The stale hint is a no-op, like the batch twin and
  // Rust (provider_lifecycle.rs); a throw halted the Runtime and could not
  // replay a Rust-recorded WAL.
  const committed = replica.state.entityRegistryActionState?.pending;
  if (
    !committed ||
    normalizeSubmitId(committed.actionHash) !== normalizeSubmitId(tx.data.actionHash) ||
    committed.actionNonce !== tx.data.actionNonce ||
    committed.generation !== tx.data.generation
  ) return [];
  const { pending, jurisdictionName } = requireTrustedPending(env, replica);
  if (normalizeSubmitId(jurisdictionName) !== normalizeSubmitId(tx.data.jurisdictionName)) {
    throw new Error(`ENTITY_REGISTRY_ACTION_COMMITTED_INTENT_MISMATCH:${tx.data.entityId}`);
  }
  const identity = {
    jurisdictionName,
    entityId: replica.entityId,
    signerId: replica.signerId,
    actionHash: pending.actionHash,
    actionNonce: pending.actionNonce,
    generation: pending.generation,
  };
  if (hasPendingCommittedEntityRegistryAction(env, identity)) return [];
  const previous = getMatchingEntityRegistryActionSubmitState(replica);
  if (previous?.terminalFailure) return [];
  if (
    previous &&
    previous.submitAttempts > 0 &&
    env.state.timestamp < entityRegistryActionRetryAt(previous, identity)
  ) return [];
  const witness = replica.hankoWitness?.get(pending.actionHash);
  if (!witness || witness.type !== 'entityRegistryAction') {
    throw new Error(`ENTITY_REGISTRY_ACTION_HANKO_WITNESS_MISSING:${replica.entityId}:${pending.actionHash}`);
  }
  const attemptNumber = (previous?.submitAttempts ?? 0) + 1;
  if (!Number.isSafeInteger(attemptNumber)) {
    throw new Error('ENTITY_REGISTRY_ACTION_ATTEMPT_NUMBER_EXHAUSTED');
  }
  const attemptId = buildEntityRegistryActionAttemptId({ ...identity, attemptNumber });
  const attemptedAt = env.state.timestamp;
  replica.entityRegistryActionSubmitState = {
    jurisdictionName,
    actionHash: pending.actionHash,
    actionNonce: pending.actionNonce,
    generation: pending.generation,
    submitAttempts: attemptNumber,
    lastSubmittedAt: attemptedAt,
    ...(previous?.txHash ? { txHash: previous.txHash } : {}),
    ...(previous?.lastFailure ? { lastFailure: structuredClone(previous.lastFailure) } : {}),
    ...(previous?.terminalFailure ? { terminalFailure: structuredClone(previous.terminalFailure) } : {}),
    ...(previous?.lastResultAttemptId ? { lastResultAttemptId: previous.lastResultAttemptId } : {}),
    ...(previous?.lastResultAt !== undefined ? { lastResultAt: previous.lastResultAt } : {}),
    ...(previous?.lastResultOutcome ? { lastResultOutcome: previous.lastResultOutcome } : {}),
    ...(previous?.lastResultFingerprint ? { lastResultFingerprint: previous.lastResultFingerprint } : {}),
    ...(previous?.resultFingerprints ? { resultFingerprints: { ...previous.resultFingerprints } } : {}),
    ...(previous?.resultFingerprintOrder ? { resultFingerprintOrder: [...previous.resultFingerprintOrder] } : {}),
  };
  const jTx: ActionJTx = {
    type: pending.payload.kind === 'entityTransferTokens'
      ? 'entityRegistryTransfer'
      : pending.payload.kind === 'releaseControlShares'
        ? 'entityRegistryReleaseControlShares'
        : 'entityRegistryCancelAction',
    entityId: replica.entityId,
    data: {
      intent: structuredClone(pending),
      signerId: replica.signerId,
      hankoSignature: witness.hanko,
      runtimeSubmitAttempt: {
        attemptId,
        attemptNumber,
        attemptedAt,
        generation: pending.generation,
      },
    },
    timestamp: attemptedAt,
  } as ActionJTx;
  return [{ jurisdictionName, jTxs: [jTx] }];
};

export const canSubmitEntityRegistryActionLocally = (env: RuntimeReplica, signerId: string): boolean => {
  const signer = normalizeSubmitId(signerId);
  return signer === normalizeSubmitId(env.runtimeId) || Boolean(getLocalSignerPrivateKey(env, signer));
};
