import { getSignerPrivateKeyIfAvailable } from '../../account/crypto';
import { extractEntityId, extractSignerId } from '../../protocol/identity';
import { createStructuredLogger } from '../../support/logger';
import { announceCertifiedLocalProfiles } from '../envelope/gossip/local-profile-lifecycle';
import { committedOutboxPaused } from '../delivery/readiness';
import { computeEntityProfileHash } from '../../entity/profile/profile-descriptor';
import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica } from '../types';
import {
  dispatchEntityOutputs,
  planEntityOutputs,
  pruneSettledOutputs,
  type PlannedRemoteOutput,
  type RuntimeOutputRoutingDeps,
} from '../delivery/topology/output-routing';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import { createPreparedOutputGraph, type PreparedOutputGraph } from '../delivery/prepared-output';
import { isLocalRuntimeOutput, localOutputIncludedIn } from '../delivery/local-outbox';

const runtimeLog = createStructuredLogger('runtime');

const collectLocallySignableEntityIds = (env: RuntimeReplica): Set<string> => {
  const entityIds = new Set<string>();
  for (const replicaKey of env.state.eReplicas.keys()) {
    const signerId = extractSignerId(replicaKey);
    if (!signerId || getSignerPrivateKeyIfAvailable(env, signerId) === null) continue;
    entityIds.add(extractEntityId(replicaKey).toLowerCase());
  }
  return entityIds;
};

export const hasCertifiedCurrentProfileWitness = (replica: EntityReplica): boolean => {
  const currentHash = computeEntityProfileHash(replica.state);
  return replica.hankoWitness?.get(currentHash)?.type === 'profile';
};

const hasCurrentProfileWitness = (env: RuntimeReplica, entityId: string): boolean => {
  for (const replica of env.state.eReplicas.values()) {
    if (replica.entityId.toLowerCase() !== entityId) continue;
    if (hasCertifiedCurrentProfileWitness(replica)) return true;
  }
  return false;
};

export type CommittedEntityOutputPlan = {
  remoteOutputs: PlannedRemoteOutput[];
  preparedOutputGraph: PreparedOutputGraph;
};

export const dispatchCommittedEntityOutputs = async (
  env: RuntimeReplica,
  changedEntityIds: ReadonlySet<string>,
  plan: CommittedEntityOutputPlan,
  routing: RuntimeOutputRoutingDeps,
): Promise<void> => {
  const p2p = ensureRuntimeInfrastructure(env).p2p ?? null;
  const localIds = collectLocallySignableEntityIds(env);
  const changedLocalIds = [...changedEntityIds].filter(
    entityId => localIds.has(entityId) && hasCurrentProfileWitness(env, entityId),
  );
  const getProfile = env.gossip?.getProfile;
  const newIds = changedLocalIds.filter(entityId => getProfile?.(entityId) === undefined);
  const refreshIds = changedLocalIds.filter(entityId => getProfile?.(entityId) !== undefined);

  if (p2p && plan.remoteOutputs.length > 0 && newIds.length > 0) {
    await p2p.announceProfilesForEntitiesNow(newIds, 'pre-output-profile-refresh', false);
  } else if (!p2p && changedLocalIds.length > 0) {
    await announceCertifiedLocalProfiles(env, changedLocalIds);
  }
  if (plan.remoteOutputs.length > 0 && env.quietRuntimeLogs !== true) {
    runtimeLog.debug('side_effect.remote_outputs.dispatch', {
      remoteOutputs: plan.remoteOutputs.length,
    });
  }
  // Sovereign clients open only the routes used by this committed frame. A
  // Signed profiles select direct hub endpoints or authenticated user relay.
  // Hub servers already own inbound user sessions and must
  // not dial every user back.
  const unroutedEntityIds = (env.pendingNetworkOutputs ?? [])
    .filter(output => !output.runtimeId && !isLocalRuntimeOutput(env, output))
    .map(output => output.entityId.toLowerCase());
  const prefetchEntityIds = Array.from(new Set([
    ...plan.remoteOutputs.map(({ output }) => output.entityId.toLowerCase()),
    ...unroutedEntityIds,
  ]));
  if (p2p && !env.infrastructure?.directEntityInputsDispatch && prefetchEntityIds.length > 0) {
    const targetEntityIds = prefetchEntityIds;
    let transportReady: boolean;
    try {
      // A cold peer must not hold the frame writer while handshaking.
      // Its authenticated readiness edge wakes this writer to retry the durable outbox.
      transportReady = p2p.prepareEntityRoutes(targetEntityIds, { prefetchMissing: true });
    } catch (error) {
      env.error('network', 'OUTPUT_CONNECT_FAILED', {
        targetEntityIds,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (!transportReady) {
      runtimeLog.debug('side_effect.remote_outputs.waiting_for_session', {
        targetEntityIds,
        remoteOutputs: plan.remoteOutputs.length,
      });
    }
  }
  const committedOutbox = env.pendingNetworkOutputs ?? [];
  // P2P can already be dialing restored peers. Releasing the catch-up
  // fence wakes the writer, which then owns the first delivery attempt.
  if (committedOutboxPaused(env.infrastructure)) {
    if (plan.remoteOutputs.length > 0) {
      runtimeLog.debug('side_effect.remote_outputs.retained_until_catchup', { remoteOutputs: plan.remoteOutputs.length });
    }
    return;
  }
  dispatchEntityOutputs(env, plan.remoteOutputs, routing, plan.preparedOutputGraph);
  const retainedRemoteKeys = new Set((env.pendingNetworkOutputs ?? []).map(output =>
    plan.preparedOutputGraph.prepare(output).routeKey));
  env.pendingNetworkOutputs = committedOutbox.filter(output =>
    isLocalRuntimeOutput(env, output) || !output.runtimeId || retainedRemoteKeys.has(plan.preparedOutputGraph.prepare(output).routeKey));
  // dispatchEntityOutputs retires only accepted units; readiness changes wake
  // the same Runtime writer to republish the existing remaining outbox.
  if (p2p && refreshIds.length > 0) {
    await p2p.announceProfilesForEntitiesNow(refreshIds, 'routing-profile-refresh', false);
  }
  if (p2p && plan.remoteOutputs.length === 0 && newIds.length > 0) {
    // First publication is not debounced: peers cannot route to an entity
    // whose profile they have never seen. Awaiting also keeps publication
    // failure attached to the exact committed side-effect instead of hiding it
    // in a timer callback with no causal owner.
    await p2p.announceProfilesForEntitiesNow(newIds, 'routing-profile-new', false);
  }

};

/** Called only under the Runtime writer: delivery never manufactures a frame. */
export const flushCommittedNetworkOutputs = async (
  env: RuntimeReplica,
  routing: RuntimeOutputRoutingDeps,
): Promise<void> => {
  if (!env.pendingNetworkOutputs?.length) return;
  const graph = createPreparedOutputGraph();
  const plan = planEntityOutputs(env, pruneSettledOutputs(env, env.pendingNetworkOutputs), routing, graph);
  env.pendingNetworkOutputs = plan.orderedOutputs;
  if (plan.localOutputs.length > 0) {
    const queued = localOutputIncludedIn(env.runtimeMempool?.entityInputs ?? [], plan.localOutputs);
    routing.enqueueRuntimeInputs(env, plan.localOutputs.filter(output => !queued(output)), undefined, undefined, env.state.timestamp);
  }
  await runCommittedRecoveryBarrier(env, plan.remoteOutputs.length, 0, 0);
  await dispatchCommittedEntityOutputs(env, new Set(), plan, routing);
};

export const runCommittedRecoveryBarrier = async (
  env: RuntimeReplica,
  remoteCount: number,
  jSideEffectCount: number,
  runtimeInfraEffectCount: number,
): Promise<void> => {
  const barrier = ensureRuntimeInfrastructure(env).recoveryBackupBarrier;
  const jInputCount = jSideEffectCount + runtimeInfraEffectCount;
  if (!barrier || (remoteCount === 0 && jInputCount === 0)) return;
  try {
    await barrier(env, { height: env.state.height, remoteOutputCount: remoteCount, jInputCount });
  } catch (error) {
    env.error('system', 'RECOVERY_BACKUP_BARRIER_FAILED', {
      height: env.state.height,
      remoteOutputCount: remoteCount,
      jInputCount,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
};
