import type { RuntimeReplica } from '../../../../runtime/types';
import type { Profile } from '../../../../entity/profile';
import { type RelayStore } from '../../../network/relay/store';
import { normalizeRuntimeId } from '../../../network/p2p/auth/runtime-id';
import { safeStringify } from '../../../../protocol/serialization';
import { normalizeEntityRef } from '../../../../support/boundary-guards';

const buildKnownProfileBundle = (
  input: {
    env: RuntimeReplica | null;
    relayStore: RelayStore | null;
    entityId: string;
  },
): { profile: Profile | null; peers: Profile[] } => {
  const target = normalizeEntityRef(input.entityId);
  if (!target) return { profile: null, peers: [] };

  // Both stores are already keyed by canonical EntityId. Never rebuild or scan
  // the directory here: one Hub profile can reference thousands of peers, so a
  // linear lookup per peer turns this inspection route into an O(N²) Runtime
  // stall. Live Runtime data intentionally overrides a relay cache copy.
  const lookup = (wanted: string): Profile | null =>
    input.env?.gossip?.profiles.get(wanted)
    ?? input.relayStore?.gossipProfiles.get(wanted)?.profile
    ?? null;

  const profile = lookup(target);
  if (!profile) return { profile: null, peers: [] };

  const peerIds = new Set<string>();
  for (const peerId of Array.isArray(profile.publicAccounts) ? profile.publicAccounts : []) {
    const normalized = normalizeEntityRef(peerId);
    if (normalized) peerIds.add(normalized);
  }
  for (const account of Array.isArray(profile.accounts) ? profile.accounts : []) {
    const normalized = normalizeEntityRef(account?.counterpartyId);
    if (normalized) peerIds.add(normalized);
  }

  const peers: Profile[] = [];
  for (const peerId of peerIds) {
    const peer = lookup(peerId);
    if (peer) peers.push(peer);
  }
  return { profile, peers };
};

export const gossipProfileEntityId = (request: Request): string => {
  const entityId = normalizeEntityRef(new URL(request.url).searchParams.get('entityId'));
  return /^0x[0-9a-f]{64}$/.test(entityId) ? entityId : '';
};

/** One profile inspection contract for API, Hub, and multiplexed Runtime. */
export const handleKnownProfileRequest = (input: {
  request: Request;
  env: RuntimeReplica | null;
  relayStore: RelayStore | null;
  headers: HeadersInit;
}): Response => {
  const entityId = gossipProfileEntityId(input.request);
  if (!entityId) {
    return new Response(safeStringify({ ok: false, error: 'entityId is required' }), {
      status: 400,
      headers: input.headers,
    });
  }
  const bundle = buildKnownProfileBundle({
    env: input.env,
    relayStore: input.relayStore,
    entityId,
  });
  return new Response(safeStringify({
    ok: true,
    entityId,
    found: bundle.profile !== null,
    profile: bundle.profile,
    peers: bundle.peers,
  }), { headers: input.headers });
};

export const buildDebugEntitiesPayload = (input: {
  relayStore: RelayStore;
  query?: string;
  limit?: number;
  onlineOnly?: boolean;
  serverTime?: number;
}): {
  ok: true;
  totalRegistered: number;
  returned: number;
  serverTime: number;
  entities: Array<{
    entityId: string;
    runtimeId: string | undefined;
    name: string;
    isHub: boolean;
    online: boolean;
    lastUpdated: number;
    accounts: Profile['accounts'];
    publicAccounts: Profile['publicAccounts'];
    metadata: Profile['metadata'];
  }>;
} => {
  const q = normalizeEntityRef(input.query);
  const limit = Math.max(1, Math.min(5000, Number(input.limit || 1000)));
  const onlineOnly = input.onlineOnly === true;
  const entities = Array.from(input.relayStore.gossipProfiles.entries())
    .map(([entityId, entry]) => {
      const profile = entry.profile || {};
      const runtimeId = typeof profile.runtimeId === 'string' ? profile.runtimeId : undefined;
      const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
      const name =
        typeof profile.name === 'string' && profile.name.trim().length > 0
          ? profile.name.trim()
          : entityId;
      const isHub = profile.metadata.isHub === true;
      const online = normalizedRuntimeId ? input.relayStore.clients.has(normalizedRuntimeId) : false;
      return {
        entityId,
        runtimeId: normalizedRuntimeId || runtimeId,
        name,
        isHub,
        online,
        lastUpdated: Number(profile.lastUpdated || entry.timestamp || 0),
        accounts: profile.accounts,
        publicAccounts: profile.publicAccounts,
        metadata: profile.metadata,
      };
    })
    .filter(entity => {
      if (onlineOnly && !entity.online) return false;
      if (!q) return true;
      const blob = `${entity.entityId} ${entity.runtimeId || ''} ${entity.name}`.toLowerCase();
      return blob.includes(q);
    })
    .sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0))
    .slice(0, limit);

  return {
    ok: true,
    totalRegistered: input.relayStore.gossipProfiles.size,
    returned: entities.length,
    serverTime: input.serverTime ?? Date.now(),
    entities,
  };
};
