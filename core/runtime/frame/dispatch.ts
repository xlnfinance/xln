import { getSignerPrivateKeyIfAvailable } from '../../account/crypto';
import { extractEntityId, extractSignerId } from '../../protocol/identity';
import { createStructuredLogger } from '../../support/logger';
import { announceCertifiedLocalProfiles } from '../../network/p2p/gossip/local-profile-lifecycle';
import { computeEntityProfileHash } from '../../entity/profile/profile-descriptor';
import type { EntityReplica } from '../../entity/types';
import type { RoutedEntityInput, RuntimeReplica } from '../types';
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

const OUTPUT_CONNECT_TIMEOUT_MS = 10_000;

export const dispatchCommittedEntityOutputs = async (
  env: RuntimeReplica,
  changedEntityIds: ReadonlySet<string>,
  plan: CommittedEntityOutputPlan,
  routing: RuntimeOutputRoutingDeps,
): Promise<void> => {
  // A restored outbox can exist before the first watcher frame. Keep the
  // committed order intact until the supervisor releases all peers.
  if (env.infrastructure?.supervisedObservation) return;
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
  if (p2p && !env.infrastructure?.directEntityInputsDispatch && plan.remoteOutputs.length > 0) {
    const targetEntityIds = Array.from(new Set(
      plan.remoteOutputs.map(({ output }) => output.entityId.toLowerCase()),
    ));
    let transportReady: boolean;
    try {
      transportReady = await p2p.bootstrapEntityRoutes(targetEntityIds, OUTPUT_CONNECT_TIMEOUT_MS);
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
  // A wallet behind the j-catchup fence has no transport yet: P2P starts when
  // the fence opens. Its outputs are already in the durable outbox, and the
  // first deliverable route wakes the writer to send them; routing them now
  // would only fail and halt the Runtime.
  const awaitsTransport = !p2p && !env.infrastructure?.directEntityInputsDispatch &&
    env.infrastructure?.entityInputsReady === false;
  if (awaitsTransport) {
    if (plan.remoteOutputs.length > 0) {
      runtimeLog.debug('side_effect.remote_outputs.retained_until_catchup', { remoteOutputs: plan.remoteOutputs.length });
    }
    return;
  }
  dispatchEntityOutputs(env, plan.remoteOutputs, routing, plan.preparedOutputGraph);
  const retainedRemoteKeys = new Set((env.pendingNetworkOutputs ?? []).map(output =>
    plan.preparedOutputGraph.prepare(output).routeKey));
  env.pendingNetworkOutputs = committedOutbox.filter(output =>
    isLocalRuntimeOutput(env, output) || retainedRemoteKeys.has(plan.preparedOutputGraph.prepare(output).routeKey));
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

const verifyRestoredCrossJRoutes = async (env: RuntimeReplica, pending: readonly RoutedEntityInput[]) => {
  const p2p = env.infrastructure?.p2p;
  if (!p2p) return;
  // The WAL pins the original destination, not current transport authority.
  // Re-admit cached profiles through P2P before the first live plan. A forged
  // endpoint or another signer must still fail the normal route checks.
  const targets = new Set<string>();
  for (const output of pending) {
    if (output.entityTxs?.[0]?.type !== 'runtimeOutput' || isLocalRuntimeOutput(env, output)) continue;
    if (!p2p.getVerifiedRuntimeRoute(output.entityId)) targets.add(output.entityId.toLowerCase());
  }
  if (!targets.size) return;
  const profiles = Array.from(targets, id => env.gossip.getProfile(id)).filter(profile => profile !== undefined);
  if (profiles.length) await p2p.admitSharedProfiles(profiles);
};

/** Called only under the Runtime writer: delivery never manufactures a frame. */
export const flushCommittedNetworkOutputs = async (
  env: RuntimeReplica,
  routing: RuntimeOutputRoutingDeps,
): Promise<void> => {
  if (env.infrastructure?.supervisedObservation || !env.pendingNetworkOutputs?.length) return;
  const graph = createPreparedOutputGraph();
  const pending = pruneSettledOutputs(env, env.pendingNetworkOutputs);
  await verifyRestoredCrossJRoutes(env, pending);
  const plan = planEntityOutputs(env, pending, routing, graph);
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
