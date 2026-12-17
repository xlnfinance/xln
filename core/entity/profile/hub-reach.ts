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
// Hubs of one owner can grant each other any credit for free, so only links
// co-signed by an anchor (a hub the caller runs itself) earn a recommendation.
export function hubReach(
  profiles: readonly Profile[], onlineIds: ReadonlySet<string>, tokenId: number, anchors: ReadonlySet<string>,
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
  const proofs = new Map<string, { links: number; capacity: bigint }>();
  const leaders = new Map<string, { links: number; capacity: bigint }>();
  for (const [id, hub] of hubs) {
    const direct = edges.get(id) ?? [];
    const stats: Reach = { online: onlineIds.has(id), peers: direct.length, reachable: 0, outCapacity: 0n, recommended: false };
    result.set(id, stats);
    if (!direct.length) continue;
    const reached = new Set<string>();
    const anchor = anchors.has(id);
    const proof = { links: Number(anchor), capacity: 0n };
    let total = 0n;
    for (const { to, capacity } of direct) {
      total += capacity;
      if (anchors.has(to)) proof.links += 1;
      if (anchor || anchors.has(to)) proof.capacity += capacity;
      reached.add(to);
      for (const next of edges.get(to) ?? []) reached.add(next.to);
    }
    stats.outCapacity = floorProfileCapacity(total);
    reached.delete(id);
    stats.reachable = reached.size;
    proof.capacity = floorProfileCapacity(proof.capacity);
    if (!proof.capacity) continue;
    proofs.set(id, proof);
    const stack = getJurisdictionStackId(hub.metadata.jurisdiction);
    const leader = leaders.get(stack);
    if (!leader || proof.links > leader.links ||
        (proof.links === leader.links && proof.capacity > leader.capacity)) {
      leaders.set(stack, proof);
    }
  }
  for (const [id, hub] of hubs) {
    const stats = result.get(id);
    const proof = proofs.get(id);
    const best = leaders.get(getJurisdictionStackId(hub.metadata.jurisdiction));
    if (stats && proof && best) stats.recommended = proof.links === best.links && proof.capacity === best.capacity;
  }
  return result;
}
