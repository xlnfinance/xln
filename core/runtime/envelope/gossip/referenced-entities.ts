import { crossJurisdictionRouteProfileEntityIds } from '../../../extensions/cross-j/boundary';
import { remoteBoardSeatEntityIds } from '../../delivery/topology/board-seat';
import type { RuntimeReplica } from '../../types';

/**
 * Entities whose route this Runtime may need for work that it already holds: its own Entities, Account
 * counterparties (their same-network orders live in those Accounts), other devices of a shared Entity, parties
 * of a cross-network order, and receivers of outputs that wait for delivery.
 */
const readReferencedEntities = (env: RuntimeReplica): ((entityId: string) => boolean) => {
  const replicas = [...env.state.eReplicas.values()];
  const others = new Set((env.pendingNetworkOutputs ?? []).map(output => output.entityId.toLowerCase()));
  for (const replica of replicas) {
    others.add(replica.entityId.toLowerCase());
    for (const seat of remoteBoardSeatEntityIds(env, replica)) others.add(seat);
    for (const routes of [replica.state.crossJurisdictionSwaps, replica.state.crossJurisdictionAuthorizations]) {
      for (const route of routes?.values() ?? []) {
        for (const party of crossJurisdictionRouteProfileEntityIds(route)) others.add(party);
      }
    }
  }
  return entityId => others.has(entityId) || replicas.some(replica => replica.state.accounts.has(entityId));
};

/**
 * One view serves every profile heard until a frame commits or the outbox changes: to build it reads every order
 * and every waiting output, too much for each profile of a stranger. Accounts are always read live.
 */
export const createReferencedEntitiesView = (
  readEnv: () => RuntimeReplica,
): (() => (entityId: string) => boolean) => {
  let built: { source: readonly unknown[]; isReferenced: (entityId: string) => boolean } | undefined;
  return () => {
    const env = readEnv();
    const source = [env.state.eReplicas, env.state.height, env.pendingNetworkOutputs];
    if (!built?.source.every((part, index) => part === source[index])) {
      built = { source, isReferenced: readReferencedEntities(env) };
    }
    return built.isReferenced;
  };
};
