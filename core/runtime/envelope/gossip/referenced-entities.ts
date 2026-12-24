import { crossJurisdictionRouteProfileEntityIds } from '../../../extensions/cross-j/boundary';
import { remoteBoardSeatEntityIds } from '../../delivery/topology/board-seat';
import type { RuntimeReplica } from '../../types';

/**
 * Entities whose route this Runtime may need for work that it already holds: its own Entities, Account
 * counterparties (their same-network orders live in those Accounts), other devices of a shared Entity, parties
 * of a cross-network order, and receivers of outputs that wait for delivery.
 */
export const viewReferencedEntities = (env: RuntimeReplica): ((entityId: string) => boolean) => {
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
