import { LIMITS } from '../../config/constants';
import type { RuntimeReplica } from '../types';

// Admission is process-local. It must never affect a replay or a committed frame.
const draining = new WeakSet<RuntimeReplica>();

export const hubUnderPressure = (env: RuntimeReplica): boolean => {
  const queue = env.runtimeMempool;
  const inputs = (queue?.entityInputs.length ?? 0) + (env.infrastructure?.fencedInboundEntityInputs?.count ?? 0);
  const load = Math.max(
    inputs / LIMITS.MAX_RUNTIME_MEMPOOL_ENTITY_INPUTS,
    (queue?.runtimeTxs.length ?? 0) / LIMITS.MAX_RUNTIME_MEMPOOL_RUNTIME_TXS,
    (queue?.jInputs?.length ?? 0) / LIMITS.MAX_RUNTIME_MEMPOOL_J_INPUTS,
    (env.pendingNetworkOutputs?.length ?? 0) / LIMITS.MAX_PENDING_NETWORK_OUTPUTS,
  );
  if (load >= 0.8) draining.add(env);
  else if (load <= 0.5) draining.delete(env);
  return draining.has(env);
};

// Caller authenticates the peer. A profile alone cannot claim a reserved slot.
// Reuse the gossip index and probe local account maps, never scan all accounts.
export const hasHubAccount = (env: RuntimeReplica, runtimeId: string): boolean => {
  const routes = env.infrastructure?.verifiedProfileRoutes;
  if (!routes?.size) return false;
  for (const id of env.gossip.getEntityIdsByRuntimeId(runtimeId)) {
    if (routes.get(id)?.runtimeId !== runtimeId) continue;
    for (const replica of env.state.eReplicas.values()) {
      if (replica.state.accounts.has(id)) return true;
    }
  }
  return false;
};
