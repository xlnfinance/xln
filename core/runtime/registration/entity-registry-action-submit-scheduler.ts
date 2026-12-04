import { normalizeSubmitId } from '../command/submit-identity';
import { ENTITY_J_SUBMIT_RETRY_MS, isEntityActiveLeader } from '../../entity/consensus/leader';
import { getJurisdictionConfigName } from '../../jurisdiction/machine/jurisdiction-runtime';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import {
  canSubmitEntityRegistryActionLocally,
  getMatchingEntityRegistryActionSubmitState,
  hasPendingCommittedEntityRegistryAction,
} from './entity-registry-action-submit-state';
import { markLocalEntityRegistryActionRuntimeTx } from './entity-registry-action-submit-auth';

type RetryActionTx = Extract<RuntimeTx, { type: 'retryEntityRegistryAction' }>;

const hasQueuedRetry = (
  env: RuntimeReplica,
  identity: RetryActionTx['data'],
): boolean => (env.runtimeMempool?.runtimeTxs ?? []).some((tx) =>
  tx.type === 'retryEntityRegistryAction' &&
  normalizeSubmitId(tx.data.jurisdictionName) === normalizeSubmitId(identity.jurisdictionName) &&
  normalizeSubmitId(tx.data.entityId) === normalizeSubmitId(identity.entityId) &&
  normalizeSubmitId(tx.data.signerId) === normalizeSubmitId(identity.signerId) &&
  normalizeSubmitId(tx.data.actionHash) === normalizeSubmitId(identity.actionHash) &&
  tx.data.actionNonce === identity.actionNonce &&
  tx.data.generation === identity.generation);

const retryIdentity = (replica: EntityReplica): RetryActionTx['data'] | null => {
  const pending = replica.state.entityRegistryActionState?.pending;
  const jurisdictionName = getJurisdictionConfigName(replica.state.config.jurisdiction);
  if (!pending || !jurisdictionName) return null;
  return {
    entityId: replica.entityId,
    signerId: replica.signerId,
    jurisdictionName,
    actionHash: pending.actionHash,
    actionNonce: pending.actionNonce,
    generation: pending.generation,
  };
};

const nextRetryAt = (replica: EntityReplica): number | null => {
  if (!replica.state.entityRegistryActionState?.pending) return null;
  const local = getMatchingEntityRegistryActionSubmitState(replica);
  if (!local || local.submitAttempts <= 0) return 0;
  if (local.terminalFailure) return null;
  return local.lastSubmittedAt + ENTITY_J_SUBMIT_RETRY_MS;
};

export const getNextEntityRegistryActionRetryTimestamp = (env: RuntimeReplica): number | null => {
  let next = Infinity;
  for (const replica of env.state.eReplicas.values()) {
    if (!isEntityActiveLeader(replica) || !canSubmitEntityRegistryActionLocally(env, replica.signerId)) continue;
    const identity = retryIdentity(replica);
    if (!identity || hasPendingCommittedEntityRegistryAction(env, identity)) continue;
    const dueAt = nextRetryAt(replica);
    if (dueAt !== null) next = Math.min(next, dueAt);
  }
  return Number.isFinite(next) ? next : null;
};

export const collectDueEntityRegistryActionRuntimeTxs = (
  env: RuntimeReplica,
  now: number,
): RetryActionTx[] => {
  const retries: RetryActionTx[] = [];
  for (const replica of env.state.eReplicas.values()) {
    if (!isEntityActiveLeader(replica) || !canSubmitEntityRegistryActionLocally(env, replica.signerId)) continue;
    const identity = retryIdentity(replica);
    if (!identity) continue;
    const local = getMatchingEntityRegistryActionSubmitState(replica);
    if (local?.terminalFailure) continue;
    if (hasPendingCommittedEntityRegistryAction(env, identity) || hasQueuedRetry(env, identity)) continue;
    const dueAt = nextRetryAt(replica);
    if (dueAt === null || dueAt > now) continue;
    retries.push(markLocalEntityRegistryActionRuntimeTx({
      type: 'retryEntityRegistryAction',
      data: identity,
    }));
  }
  return retries;
};
