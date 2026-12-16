import type { Profile, ProfileAccount, ProfileTokenCapacity } from '../entity/profile';
import { getJurisdictionStackId, parseJurisdictionStackIdentity } from '../jurisdiction/machine/jurisdiction-stack';

/** Read already-canonical BigInt capacities from a parsed gossip profile. */

type TokenCapacityLike = {
  inCapacity: bigint;
  outCapacity: bigint;
} | null | undefined;

type TokenCapContainer =
  | Map<number | string, TokenCapacityLike>
  | Record<string | number, TokenCapacityLike>
  | null
  | undefined;

export const getTokenCapacity = (
  tokenCapacities: TokenCapContainer,
  tokenId: number
): { inCapacity: bigint; outCapacity: bigint } | null => {
  if (!tokenCapacities) return null;

  let raw: TokenCapacityLike;
  if (tokenCapacities instanceof Map) {
    raw = tokenCapacities.get(tokenId) ?? tokenCapacities.get(String(tokenId));
  } else {
    raw = tokenCapacities[String(tokenId)] ?? tokenCapacities[tokenId];
  }

  if (!raw) return null;
  return raw;
};

type Peer = Pick<Profile, 'entityId' | 'accounts'> & {
  metadata: Partial<Pick<Profile['metadata'], 'profileHanko' | 'jurisdiction'>>;
};

// Callers supply profiles from verified gossip or authenticated frame evidence.
// Neither an operator's health report nor a single pin proves a public hub link.
export function mutualHubCapacity(
  from: Peer, to: Peer, row: ProfileAccount, tokenId: number,
): ProfileTokenCapacity | null {
  if (from.entityId === to.entityId || (from.metadata.profileHanko?.length ?? 0) <= 2 ||
      (to.metadata.profileHanko?.length ?? 0) <= 2) return null;
  const reverse = to.accounts.find(peer => peer.counterpartyId === from.entityId);
  if (!reverse) return null;
  const stack = getJurisdictionStackId(row.domain);
  if (!parseJurisdictionStackIdentity(stack) || stack !== getJurisdictionStackId(reverse.domain) ||
      stack !== getJurisdictionStackId(from.metadata.jurisdiction) ||
      stack !== getJurisdictionStackId(to.metadata.jurisdiction)) return null;
  const ours = getTokenCapacity(row.tokenCapacities, tokenId);
  const theirs = getTokenCapacity(reverse.tokenCapacities, tokenId);
  if (!ours || !theirs) return null;
  return {
    outCapacity: ours.outCapacity < theirs.inCapacity ? ours.outCapacity : theirs.inCapacity,
    inCapacity: ours.inCapacity < theirs.outCapacity ? ours.inCapacity : theirs.outCapacity,
  };
}
