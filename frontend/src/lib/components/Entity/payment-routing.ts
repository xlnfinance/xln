import type { Delta, DerivedDelta, Profile as GossipProfile } from '@xln/core/node/api/public/runtime-module';
import { getTokenCapacity } from '@xln/core/pathfinding/capacity';
import {
  calculateDirectionalFeePPM,
  calculateHopFee,
  sanitizeBaseFee,
  sanitizeFeePPM,
} from '@xln/core/pathfinding/fees';

export { sanitizeFeePPM };

export type CapacitySnapshot = {
  inCapacity: bigint;
  outCapacity: bigint;
};

export type DeriveDeltaFn = (delta: Delta, isLeftPerspective: boolean) => DerivedDelta;

export type LocalReplicaLike = {
  state: {
    accounts: Map<string, LocalAccountLike>;
  };
};

export type LocalAccountLike = {
  leftEntity: string;
  rightEntity: string;
  deltas: Map<number, Delta>;
};

export type HopQuote = {
  fee: bigint;
  feePPM: number;
  baseFee: bigint;
  outCap: bigint;
  inCap: bigint;
};

export function normalizeEntityId(value: string | null | undefined): string {
  return String(value || '').trim().toLowerCase();
}

export function normalizeEnvelopeKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const prefixed = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
  if (/^0x[0-9a-fA-F]{64}$/.test(prefixed)) return prefixed.toLowerCase();
  if (trimmed.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return trimmed;
  return null;
}

export function findProfileByEntityId(
  profiles: readonly GossipProfile[],
  entityId: string,
): GossipProfile | null {
  const targetId = normalizeEntityId(entityId);
  if (!targetId) return null;
  for (const profile of profiles) {
    if (normalizeEntityId(profile.entityId) === targetId) {
      return profile;
    }
  }
  return null;
}

function findTokenDelta(
  account: LocalAccountLike,
  tokenId: number,
): Delta | null {
  const directDelta = account.deltas.get(tokenId);
  if (directDelta) return directDelta;
  for (const [deltaTokenId, delta] of account.deltas.entries()) {
    if (Number(deltaTokenId) === tokenId) {
      return delta;
    }
  }
  return null;
}

function resolveReplicaPerspective(
  account: LocalAccountLike,
  fromEntityId: string,
  toEntityId: string,
): boolean {
  const fromNorm = normalizeEntityId(fromEntityId);
  const leftNorm = normalizeEntityId(account.leftEntity);
  const rightNorm = normalizeEntityId(account.rightEntity);
  if (leftNorm) return leftNorm === fromNorm;
  if (rightNorm) return rightNorm !== fromNorm;
  return fromNorm < normalizeEntityId(toEntityId);
}

export function getLocalAccountCapacity(
  replicaMap: ReadonlyMap<string, LocalReplicaLike>,
  deriveDelta: DeriveDeltaFn,
  fromEntityId: string,
  toEntityId: string,
  tokenId: number,
): CapacitySnapshot | null {
  const fromNorm = normalizeEntityId(fromEntityId);
  const toNorm = normalizeEntityId(toEntityId);

  for (const [replicaKey, replica] of replicaMap.entries()) {
    const [replicaEntityId] = replicaKey.split(':');
    if (normalizeEntityId(replicaEntityId) !== fromNorm) continue;
    for (const [counterpartyId, account] of replica.state.accounts.entries()) {
      if (normalizeEntityId(counterpartyId) !== toNorm) continue;
      const delta = findTokenDelta(account, tokenId);
      if (!delta) return null;
      const derived = deriveDelta(delta, resolveReplicaPerspective(account, fromEntityId, toEntityId));
      return {
        outCapacity: derived.outCapacity > 0n ? derived.outCapacity : 0n,
        inCapacity: derived.inCapacity > 0n ? derived.inCapacity : 0n,
      };
    }
  }

  return null;
}

export function getGossipAccountCapacity(
  profiles: readonly GossipProfile[],
  ownerEntityId: string,
  counterpartyEntityId: string,
  tokenId: number,
): CapacitySnapshot | null {
  const ownerProfile = findProfileByEntityId(profiles, ownerEntityId);
  if (!ownerProfile) return null;
  const counterpartyNorm = normalizeEntityId(counterpartyEntityId);
  const account = ownerProfile.accounts.find(
    (entry) => normalizeEntityId(entry.counterpartyId) === counterpartyNorm,
  );
  if (!account) return null;
  const capacity = getTokenCapacity(account.tokenCapacities, tokenId);
  if (!capacity) return null;
  if (capacity.outCapacity <= 0n && capacity.inCapacity <= 0n) return null;
  return capacity;
}

export function getDirectionalEdgeCapacity(
  replicaMap: ReadonlyMap<string, LocalReplicaLike>,
  profiles: readonly GossipProfile[],
  deriveDelta: DeriveDeltaFn,
  fromEntityId: string,
  toEntityId: string,
  tokenId: number,
): bigint {
  const fromLocal = getLocalAccountCapacity(replicaMap, deriveDelta, fromEntityId, toEntityId, tokenId);
  const toLocal = getLocalAccountCapacity(replicaMap, deriveDelta, toEntityId, fromEntityId, tokenId);
  const fromGossip = getGossipAccountCapacity(profiles, fromEntityId, toEntityId, tokenId);
  const toGossip = getGossipAccountCapacity(profiles, toEntityId, fromEntityId, tokenId);

  // Authoritative local committed state takes precedence over gossip so stale
  // gossip can never inflate a depleted local channel.
  const hasFrom = fromLocal !== null || fromGossip !== null;
  const hasTo = toLocal !== null || toGossip !== null;
  const fromOut = fromLocal !== null ? fromLocal.outCapacity : (fromGossip?.outCapacity ?? 0n);
  const toIn = toLocal !== null ? toLocal.inCapacity : (toGossip?.inCapacity ?? 0n);

  if (hasFrom && hasTo) return fromOut < toIn ? fromOut : toIn;
  if (hasFrom) return fromOut;
  if (hasTo) return toIn;
  return 0n;
}

export function hasCertifiedEntityEncryptionKey(
  _replicaMap: ReadonlyMap<string, LocalReplicaLike>,
  profiles: readonly GossipProfile[],
  entityId: string,
): boolean {
  const targetId = normalizeEntityId(entityId);
  if (!targetId) return false;

  const profile = findProfileByEntityId(profiles, entityId);
  if (!profile?.metadata.profileHanko || !profile.runtimeSignature) return false;
  return normalizeEnvelopeKey(profile.entityEncryptionPublicKey) !== null;
}

export function quoteHop(
  replicaMap: ReadonlyMap<string, LocalReplicaLike>,
  profiles: readonly GossipProfile[],
  deriveDelta: DeriveDeltaFn,
  fromEntityId: string,
  toEntityId: string,
  tokenId: number,
  amountIn: bigint,
  defaultUnknownHopFeePPM: number,
): HopQuote | null {
  const profile = findProfileByEntityId(profiles, fromEntityId);
  const directionalOutCap = getDirectionalEdgeCapacity(
    replicaMap,
    profiles,
    deriveDelta,
    fromEntityId,
    toEntityId,
    tokenId,
  );
  if (directionalOutCap <= 0n) return null;

  const tokenCapacity =
    getLocalAccountCapacity(replicaMap, deriveDelta, fromEntityId, toEntityId, tokenId)
    ?? getGossipAccountCapacity(profiles, fromEntityId, toEntityId, tokenId);
  const inCap = tokenCapacity?.inCapacity ?? 0n;
  const baseFeePPM = sanitizeFeePPM(profile?.metadata.routingFeePPM, defaultUnknownHopFeePPM);
  const feePPM = calculateDirectionalFeePPM(baseFeePPM, directionalOutCap, inCap);
  const baseFee = sanitizeBaseFee(profile?.metadata.baseFee ?? 0n);

  return {
    fee: calculateHopFee(amountIn, feePPM, baseFee),
    feePPM,
    baseFee,
    outCap: directionalOutCap,
    inCap,
  };
}
