/**
 * Route graphs of the relay, one per token. Every announcement changes the directory, so a graph is
 * reused for a few seconds after a change of somebody else. A change of the source or the target
 * always builds a new one: a person who has just opened an Account finds a route at once.
 */

import type { NetworkGraph } from '../../../../pathfinding/graph';
import {
  buildRouteGraph, DEFAULT_ROUTE_TOKEN_ID, type GossipRouteToRequest,
} from '../../p2p/gossip/profile-batch';
import type { RelayStore } from '../store';

const REUSE_MS = 5_000;
/** The default token has a place of its own that no other token can take. */
const MAX_OTHER_TOKENS = 3;

export type RouteGraphs = Map<number, { graph: NetworkGraph; seq: number; builtAt: number }>;
export type RouteGraphStore = Pick<RelayStore, 'gossipSeq' | 'gossipProfiles' | 'routeGraphs'>;

const isRecent = (builtAt: number, now: number): boolean => now >= builtAt && now - builtAt < REUSE_MS;

const usableGraph = (store: RouteGraphStore, routeTo: GossipRouteToRequest, now: number): NetworkGraph | undefined => {
  const built = store.routeGraphs.get(routeTo.tokenId ?? DEFAULT_ROUTE_TOKEN_ID);
  if (!built || built.seq === store.gossipSeq) return built?.graph;
  const endChanged = [routeTo.source, routeTo.target]
    .some(entityId => (store.gossipProfiles.get(entityId)?.seq ?? 0) > built.seq);
  return endChanged || !isRecent(built.builtAt, now) ? undefined : built.graph;
};

export const needsRouteGraph = (store: RouteGraphStore, routeTo: GossipRouteToRequest, now: number): boolean =>
  store.gossipProfiles.has(routeTo.source) && store.gossipProfiles.has(routeTo.target)
  && !usableGraph(store, routeTo, now);

export const routeGraph = (store: RouteGraphStore, routeTo: GossipRouteToRequest, now: number): NetworkGraph => {
  const usable = usableGraph(store, routeTo, now);
  if (usable) return usable;
  const tokenId = routeTo.tokenId ?? DEFAULT_ROUTE_TOKEN_ID;
  const graph = buildRouteGraph(Array.from(store.gossipProfiles.values(), entry => entry.profile), tokenId);
  const others = [...store.routeGraphs].filter(([id]) => id !== DEFAULT_ROUTE_TOKEN_ID && id !== tokenId);
  if (tokenId !== DEFAULT_ROUTE_TOKEN_ID && others.length >= MAX_OTHER_TOKENS) {
    // A recent graph is never pushed out. Without a free place this one serves its asker only, who pays for it.
    const old = others.find(([, built]) => !isRecent(built.builtAt, now));
    if (!old) return graph;
    store.routeGraphs.delete(old[0]);
  }
  store.routeGraphs.set(tokenId, { graph, seq: store.gossipSeq, builtAt: now });
  return graph;
};
