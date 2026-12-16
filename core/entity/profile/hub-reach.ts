import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { buildNetworkGraph } from '../../pathfinding/graph';
import { floorProfileCapacity } from './profile-descriptor';
import type { Profile } from './index';

type Reach = {
  online: boolean;
  peers: number;
  reachable: number;
  outCapacity: bigint;
  recommended: boolean;
};

// Use the payment graph on verified, online hubs only. Capacity includes
// credit and is a rounded indication, never a balance or binding quote.
export function hubReach(
  profiles: readonly Profile[], onlineIds: ReadonlySet<string>, tokenId: number,
): Map<string, Reach> {
  const hubs = new Map<string, Profile>();
  const duplicates = new Set<string>();
  for (const profile of profiles) {
    if (!profile.metadata.isHub || !profile.metadata.profileHanko) continue;
    const id = profile.entityId.toLowerCase();
    if (hubs.has(id)) duplicates.add(id);
    hubs.set(id, profile);
  }
  for (const id of duplicates) hubs.delete(id);

  const active = new Map([...hubs].filter(([id]) => onlineIds.has(id)));
  const { edges } = buildNetworkGraph(active, tokenId);
  const result = new Map<string, Reach>();
  const leaders = new Map<string, Reach>();
  for (const [id, hub] of hubs) {
    const direct = edges.get(id) ?? [];
    const stats: Reach = { online: onlineIds.has(id), peers: direct.length, reachable: 0, outCapacity: 0n, recommended: false };
    result.set(id, stats);
    if (!direct.length) continue;
    const reached = new Set<string>();
    let total = 0n;
    for (const { to, capacity } of direct) {
      total += capacity;
      reached.add(to);
      for (const next of edges.get(to) ?? []) reached.add(next.to);
    }
    stats.outCapacity = floorProfileCapacity(total);
    reached.delete(id);
    stats.reachable = reached.size;
    if (!stats.outCapacity) continue;
    const stack = getJurisdictionStackId(hub.metadata.jurisdiction);
    const leader = leaders.get(stack);
    if (!leader || stats.reachable > leader.reachable ||
        (stats.reachable === leader.reachable && stats.outCapacity > leader.outCapacity)) {
      leaders.set(stack, stats);
    }
  }
  for (const [id, hub] of hubs) {
    const stats = result.get(id);
    const best = leaders.get(getJurisdictionStackId(hub.metadata.jurisdiction));
    if (stats && best) stats.recommended = stats.reachable === best.reachable && stats.outCapacity === best.outCapacity;
  }
  return result;
}
