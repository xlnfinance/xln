/**
 * Network Graph Structure for Payment Routing
 * Builds from gossip profiles to create routing graph
 */

import type { Profile } from '../entity/profile';
import { createStructuredLogger } from '../support/logger';
import { getTokenCapacity, mutualHubCapacity } from './capacity';
import { calculateDirectionalFeePPM, sanitizeBaseFee, sanitizeFeePPM } from './fees';

export interface AccountEdge {
  from: string;
  to: string;
  tokenId: number;
  capacity: bigint;
  baseFee: bigint; // Base fee in smallest unit
  feePPM: number; // Fee rate in parts per million
  disabled: boolean;
}

export interface NetworkGraph {
  nodes: Set<string>; // Entity IDs
  nonHubNodes?: Set<string>; // Entities with isHub !== true (cannot act as intermediate transit hops)
  edges: Map<string, AccountEdge[]>; // from -> edges[]

  // Quick lookup for account capacities
  accountCapacities: Map<
    string,
    {
      outbound: bigint;
      inbound: bigint;
    }
  >;
}

const isHubLikeProfile = (profile: Profile): boolean => {
  return profile.metadata.isHub === true;
};

const routingGraphLog = createStructuredLogger('routing.graph');

const hasRequiredRoutingMetadata = (profile: Profile): boolean => {
  const name = profile.name.trim();
  if (!name) return false;
  const routingFeePPM = Number(profile.metadata.routingFeePPM);
  return Number.isFinite(routingFeePPM) && routingFeePPM >= 0;
};

/**
 * Build network graph from gossip profiles
 */
export function buildNetworkGraph(
  profiles: Map<string, Profile>,
  tokenId: number,
  funding?: { sourceEntityId: string; accountId: string },
  localSource?: string,
): NetworkGraph {
  const nodes = new Set<string>();
  const nonHubNodes = new Set<string>();
  const edges = new Map<string, AccountEdge[]>();
  const accountCapacities = new Map<
    string,
    {
      outbound: bigint;
      inbound: bigint;
    }
  >();

  // Add all entities as nodes
  for (const profile of profiles.values()) {
    nodes.add(profile.entityId);
    if (!isHubLikeProfile(profile)) nonHubNodes.add(profile.entityId);
  }

  // Two-pass edge assembly: direct signed edges first, then non-mesh mirrors
  // only when the peer did not publish its own edge for that direction.
  const edgesByFrom = new Map<string, AccountEdge[]>();
  const directEdgeKeys = new Set<string>();
  const pendingMirrors: AccountEdge[] = [];
  const pushEdge = (edge: AccountEdge): void => {
    const existing = edgesByFrom.get(edge.from);
    if (existing) existing.push(edge);
    else edgesByFrom.set(edge.from, [edge]);
  };
  for (const profile of profiles.values()) {
    const fromEntity = profile.entityId;
    const fromIsHubLike = isHubLikeProfile(profile);

    if (fromIsHubLike && !hasRequiredRoutingMetadata(profile)) {
      routingGraphLog.error('drop_hub_profile_missing_metadata', {
        entityId: fromEntity,
        hasName: Boolean(profile.name.trim()),
        routingFeePPM: profile.metadata.routingFeePPM,
      });
      continue;
    }

    const seenCounterparties = new Set<string>();
    for (const account of profile.accounts) {
      const toEntity = account.counterpartyId;
      const counterpartyKey = toEntity.toLowerCase();
      if (seenCounterparties.has(counterpartyKey)) continue;
      seenCounterparties.add(counterpartyKey);

      const toProfile = profiles.get(toEntity);
      if (!toProfile || (isHubLikeProfile(toProfile) && !hasRequiredRoutingMetadata(toProfile))) continue;
      const mesh = fromIsHubLike && isHubLikeProfile(toProfile);
      const tokenCapacity = mesh
        ? mutualHubCapacity(profile, toProfile, account, tokenId)
        : getTokenCapacity(account.tokenCapacities, tokenId);
      // The first local hop can use the peer's token row with a live balance.
      // Later hops follow the HTLC quote: an owner's row rules out a mirror
      // even if that row advertises only other tokens.
      if (!tokenCapacity && !mesh && fromEntity === localSource) continue;
      const accountKey = `${fromEntity}:${toEntity}:${tokenId}`;
      directEdgeKeys.add(accountKey);
      if (!tokenCapacity) {
        accountCapacities.delete(accountKey);
        continue;
      }

      const baseFee = sanitizeBaseFee(profile.metadata.baseFee);
      const basePpm = sanitizeFeePPM(profile.metadata.routingFeePPM, 1);
      const feePPM = calculateDirectionalFeePPM(basePpm, tokenCapacity.outCapacity, tokenCapacity.inCapacity);

      if (
        tokenCapacity.outCapacity > 0n ||
        (!mesh && fromEntity === localSource) ||
        (funding?.sourceEntityId === fromEntity && funding.accountId === toEntity)
      ) {
        pushEdge({
          from: fromEntity,
          to: toEntity,
          tokenId,
          capacity: tokenCapacity.outCapacity,
          baseFee,
          feePPM,
          disabled: false,
        });
      }

      // Store account capacities (direct profile row always wins over mirror)
      accountCapacities.set(accountKey, {
        outbound: tokenCapacity.outCapacity,
        inbound: tokenCapacity.inCapacity,
      });
      if (mesh) continue;
      const mirrorKey = `${toEntity}:${fromEntity}:${tokenId}`;
      if (!directEdgeKeys.has(mirrorKey) && !accountCapacities.has(mirrorKey)) {
        accountCapacities.set(mirrorKey, {
          outbound: tokenCapacity.inCapacity,
          inbound: tokenCapacity.outCapacity,
        });
        if (
          tokenCapacity.inCapacity > 0n ||
          toEntity === localSource ||
          (funding?.sourceEntityId === toEntity && funding.accountId === fromEntity)
        ) {
          pendingMirrors.push({
            from: toEntity,
            to: fromEntity,
            tokenId,
            capacity: tokenCapacity.inCapacity,
            baseFee: sanitizeBaseFee(toProfile.metadata.baseFee ?? 0n),
            feePPM: calculateDirectionalFeePPM(
              sanitizeFeePPM(toProfile.metadata.routingFeePPM ?? 1, 1),
              tokenCapacity.inCapacity,
              tokenCapacity.outCapacity,
            ),
            disabled: false,
          });
        }
      }
    }
  }

  for (const mirror of pendingMirrors) {
    const mirrorKey = `${mirror.from}:${mirror.to}:${mirror.tokenId}`;
    if (!directEdgeKeys.has(mirrorKey)) pushEdge(mirror);
  }

  for (const [fromEntity, fromEdges] of edgesByFrom) {
    if (fromEdges.length > 0) edges.set(fromEntity, fromEdges);
  }

  return {
    nodes,
    nonHubNodes,
    edges,
    accountCapacities,
  };
}

/**
 * Get edge between two nodes
 */
export function getEdge(graph: NetworkGraph, from: string, to: string, tokenId: number): AccountEdge | undefined {
  const edges = graph.edges.get(from) ?? []; // Explicit undefined handling
  return edges.find(e => e.to === to && e.tokenId === tokenId);
}
