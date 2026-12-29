import { type RelayStore } from '../../network/relay/store';
import { normalizeRuntimeId } from '../../network/p2p/auth/runtime-id';
import { compareStableText } from '../../../protocol/serialization';
import { hubProcessAvailable } from '../health/health-model';
import type { HubChild } from '../orchestrator-types';
import { getJurisdictionStackId, parseJurisdictionStackIdentity } from '../../../jurisdiction/machine/jurisdiction-stack';
import { hubReach } from '../../../entity/profile/hub-reach';
import { HUB_MESH_TOKEN_ID } from '../mesh/mesh-common';
import { attachTestnetLinks, type PublicTestnetLink } from '../mesh/testnet-links';

export type PublicHubJurisdiction = {
  name: string;
  chainId?: number;
  depositoryAddress?: string;
  entityRegistryAddress?: string;
};

export type PublicHubDiscoveryHub = {
  entityId: string;
  runtimeId: string | null;
  name: string;
  bio: null;
  website: null;
  wsUrl: string | null;
  publicAccounts: [];
  metadata: {
    isHub: true;
    jurisdiction?: PublicHubJurisdiction;
  };
  lastUpdated: number;
  online: boolean;
  links?: PublicTestnetLink[];
  routing?: {
    tokenId: number;
    peers: number;
    reachable: number;
    outCapacity: string;
    recommended: boolean;
  };
  /** The share of a payment that this hub takes to route it, from its own signed profile. Display only. */
  routingFeePPM?: number;
  /** Who says this Entity is a Hub: this site's operator, or only its own signed profile. */
  roleSource: 'operator-config' | 'verified-gossip-profile';
};

type RawHubJurisdiction = {
  name?: string | undefined;
  chainId?: number | undefined;
  depositoryAddress?: string | undefined;
  entityRegistryAddress?: string | undefined;
};

const hubStackId = (jurisdiction: PublicHubJurisdiction | RawHubJurisdiction | undefined): string => {
  if (!jurisdiction || jurisdiction.chainId === undefined || !jurisdiction.depositoryAddress) return '';
  const stackId = getJurisdictionStackId({
    chainId: jurisdiction.chainId,
    depositoryAddress: jurisdiction.depositoryAddress,
  });
  return parseJurisdictionStackIdentity(stackId) ? stackId : '';
};

const buildJurisdictionMetadata = (jurisdiction: RawHubJurisdiction | undefined): { jurisdiction?: PublicHubJurisdiction } => {
  const name = String(jurisdiction?.name || '').trim();
  if (!name) return {};
  return {
    jurisdiction: {
      name,
      ...(jurisdiction?.chainId !== undefined ? { chainId: jurisdiction.chainId } : {}),
      ...(jurisdiction?.depositoryAddress ? { depositoryAddress: jurisdiction.depositoryAddress } : {}),
      ...(jurisdiction?.entityRegistryAddress ? { entityRegistryAddress: jurisdiction.entityRegistryAddress } : {}),
    },
  };
};

const collectOperatorHubs = (
  hubChildren: HubChild[],
  relayStore: RelayStore,
  defaultJurisdiction: PublicHubJurisdiction | null,
  serverTime: number,
): PublicHubDiscoveryHub[] =>
  hubChildren.flatMap((child) => {
    const entityId = String(child.lastInfo?.entityId || child.lastHealth?.entityId || '').trim();
    const runtimeId = String(child.lastInfo?.runtimeId || child.lastHealth?.runtimeId || '').trim();
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    const directWsUrl = String(child.lastHealth?.directWsUrl || '').trim();
    const apiReachable = Boolean(child.lastInfo || child.lastHealth);
    const online =
      hubProcessAvailable(child)
      && apiReachable
      && Boolean(normalizedRuntimeId)
      && (relayStore.clients.has(normalizedRuntimeId) || Boolean(directWsUrl));
    const hubEntities = child.lastInfo?.hubEntities?.length
      ? child.lastInfo.hubEntities
      : [{
        entityId,
        name: child.name,
        jurisdictionName: defaultJurisdiction?.name || '',
        ...(defaultJurisdiction?.chainId !== undefined ? { chainId: defaultJurisdiction.chainId } : {}),
        ...(defaultJurisdiction?.depositoryAddress ? { depositoryAddress: defaultJurisdiction.depositoryAddress } : {}),
        ...(defaultJurisdiction?.entityRegistryAddress ? { entityRegistryAddress: defaultJurisdiction.entityRegistryAddress } : {}),
      }];
    return hubEntities
      .map((entry) => {
        const entryEntityId = String(entry?.entityId || '').trim();
        if (!entryEntityId || entry?.isHub === false) return null;
        return {
          entityId: entryEntityId,
          runtimeId: runtimeId || null,
          name: String(entry?.name || child.name || entryEntityId).trim(),
          bio: null,
          website: null,
          wsUrl: directWsUrl || null,
          publicAccounts: [] as [],
          metadata: {
            isHub: true as const,
            ...buildJurisdictionMetadata({
              name: entry?.jurisdictionName,
              chainId: entry.chainId,
              depositoryAddress: entry.depositoryAddress,
              entityRegistryAddress: entry.entityRegistryAddress,
            }),
          },
          lastUpdated: serverTime,
          online,
          roleSource: 'operator-config' as const,
        };
      })
      .filter((hub): hub is NonNullable<typeof hub> => Boolean(hub));
  });

const attachOfflineHubRouting = (
  hubsByKey: Map<string, PublicHubDiscoveryHub>,
  relayStore: RelayStore,
  operatorIds: ReadonlySet<string>,
  operatorRuntimeByStackKey: ReadonlyMap<string, string>,
): void => {
  const online = new Set(
    [...hubsByKey.values()]
      .filter(hub => hub.online && (hub.roleSource === 'operator-config' || !operatorIds.has(hub.entityId.trim().toLowerCase())))
      .map(hub => hub.entityId.trim().toLowerCase()),
  );
  const profiles = Array.from(relayStore.gossipProfiles.values(), entry => entry.profile).filter(profile => {
    if (profile?.metadata?.isHub !== true) return false;
    const id = String(profile.entityId || '').trim().toLowerCase();
    if (!operatorIds.has(id)) return true;
    const normalizedJurisdiction = buildJurisdictionMetadata(profile.metadata?.jurisdiction as RawHubJurisdiction | undefined).jurisdiction;
    const stack = hubStackId(normalizedJurisdiction);
    const expectedRuntime = stack ? operatorRuntimeByStackKey.get(`${id}@${stack}`) : undefined;
    return Boolean(expectedRuntime && normalizeRuntimeId(profile.runtimeId) === expectedRuntime);
  });
  const reach = hubReach(profiles, online, HUB_MESH_TOKEN_ID, operatorIds);
  const fees = new Map(profiles.map(profile => [String(profile.entityId).trim().toLowerCase(), profile.metadata.routingFeePPM]));
  for (const hub of hubsByKey.values()) {
    const id = hub.entityId.trim().toLowerCase();
    if (operatorIds.has(id) && hub.roleSource !== 'operator-config') continue;
    const fee = fees.get(id);
    if (typeof fee === 'number' && Number.isFinite(fee) && fee >= 0) hub.routingFeePPM = fee;
    const facts = reach.get(id);
    if (facts) hub.routing = {
      tokenId: HUB_MESH_TOKEN_ID, peers: facts.peers, reachable: facts.reachable,
      outCapacity: facts.outCapacity.toString(), recommended: facts.recommended,
    };
  }
};

export const buildPublicHubDiscoveryPayload = (input: {
  hubChildren: HubChild[];
  relayStore: RelayStore;
  defaultJurisdiction: PublicHubJurisdiction | null;
  includeOffline?: boolean;
  serverTime?: number;
}): {
  ok: true;
  count: number;
  serverTime: number;
  hubs: PublicHubDiscoveryHub[];
} => {
  const { hubChildren, relayStore, defaultJurisdiction } = input;
  const serverTime = input.serverTime ?? Date.now();
  const hubsByKey = new Map<string, PublicHubDiscoveryHub>();
  let operatorIds = new Set<string>();
  let operatorStackKeys = new Set<string>();
  let operatorStacklessIds = new Set<string>();
  const addHub = (hub: PublicHubDiscoveryHub): void => {
    const id = String(hub.entityId || '').trim().toLowerCase();
    if (!id || (!hub.online && !input.includeOffline)) return;
    const stack = hubStackId(hub.metadata.jurisdiction);
    // Operator HubChild owns its own (entityId, stack) slot and stackless id even when offline.
    if (
      hub.roleSource !== 'operator-config' &&
      ((!stack && operatorIds.has(id)) || (stack && (operatorStackKeys.has(`${id}@${stack}`) || operatorStacklessIds.has(id))))
    ) {
      return;
    }
    const key = stack ? `${id}@${stack}` : id;
    const existing = hubsByKey.get(key);
    if (existing?.roleSource === 'operator-config' && hub.roleSource !== 'operator-config') return;
    if (!existing || (hub.online && !existing.online) ||
        (hub.online === existing.online && hub.metadata.jurisdiction && !existing.metadata.jurisdiction)) {
      hubsByKey.set(key, hub);
    }
  };

  const operatorHubs = collectOperatorHubs(hubChildren, relayStore, defaultJurisdiction, serverTime);
  attachTestnetLinks(operatorHubs, hubChildren, serverTime);
  operatorIds = new Set(operatorHubs.map(hub => hub.entityId.trim().toLowerCase()));
  const operatorRuntimeByStackKey = new Map<string, string>();
  for (const hub of operatorHubs) {
    const id = hub.entityId.trim().toLowerCase();
    const stack = hubStackId(hub.metadata.jurisdiction);
    const runtime = normalizeRuntimeId(hub.runtimeId);
    if (id && stack) operatorRuntimeByStackKey.set(`${id}@${stack}`, runtime);
    else if (id) operatorStacklessIds.add(id);
  }
  operatorStackKeys = new Set(operatorRuntimeByStackKey.keys());
  operatorHubs.forEach(addHub);

  for (const entry of relayStore.gossipProfiles.values()) {
    const profile = entry.profile;
    if (profile?.metadata?.isHub !== true) continue;
    const profileId = String(profile.entityId || '').trim().toLowerCase();
    if (!profileId) continue;
    const runtimeId = normalizeRuntimeId(profile.runtimeId);
    const online = Boolean(runtimeId && relayStore.clients.has(runtimeId));
    const jurisdiction = profile.metadata?.jurisdiction as RawHubJurisdiction | undefined;
    addHub({
      entityId: String(profile.entityId || '').trim(),
      runtimeId: runtimeId || profile.runtimeId || null,
      name: String(profile.metadata.hubName || profile.name || profile.entityId).trim(),
      bio: null,
      website: null,
      wsUrl: String(profile.wsUrl || '').trim() || null,
      publicAccounts: [],
      metadata: {
        isHub: true,
        ...buildJurisdictionMetadata(jurisdiction),
      },
      lastUpdated: Number(profile.lastUpdated || entry.timestamp || serverTime),
      online,
      // Gossip never grants operator-config authority; HubChild is the sole source.
      roleSource: 'verified-gossip-profile',
    });
  }

  if (input.includeOffline) {
    attachOfflineHubRouting(hubsByKey, relayStore, operatorIds, operatorRuntimeByStackKey);
  }
  // Anyone may publish a hub under any name, so the operator's own come first.
  const hubs = Array.from(hubsByKey.values())
    .sort((left, right) =>
      Number(right.roleSource === 'operator-config') - Number(left.roleSource === 'operator-config') ||
      compareStableText(String(left.metadata.jurisdiction?.name || ''), String(right.metadata.jurisdiction?.name || '')) ||
      compareStableText(left.name, right.name)
    );

  return {
    ok: true,
    count: hubs.length,
    serverTime,
    hubs,
  };
};

const HUB_LISTING_SHARED_MS = 2_000;

/** The list walks every gossiped hub, which strangers add for free, so requests share one walk per interval. */
export const shareHubListing = (build: (includeOffline: boolean) => Promise<string>, now = Date.now) => {
  const recent = new Map<boolean, { at: number; body: Promise<string> }>();
  return (includeOffline: boolean): Promise<string> => {
    const shared = recent.get(includeOffline);
    if (shared && now() - shared.at < HUB_LISTING_SHARED_MS) return shared.body;
    const body = build(includeOffline);
    recent.set(includeOffline, { at: now(), body });
    return body;
  };
};

export type DebugEntityEntry = {
  entityId: string;
  runtimeId?: string | undefined;
  name: string;
  isHub: boolean;
  online: boolean;
  lastUpdated: number;
  accounts: unknown[];
  publicAccounts: unknown[];
  metadata: Record<string, unknown>;
};

const DEBUG_ENTITY_DEFAULT_LIMIT = 1000;
const DEBUG_ENTITY_MAX_LIMIT = 5000;

export class DebugEntityLimitError extends Error {
  readonly code = 'DEBUG_ENTITY_LIMIT_INVALID';
}

// A malformed limit used to become NaN and silently return an empty list.
export const parseDebugEntityLimit = (raw: string | null): number => {
  if (!raw) return DEBUG_ENTITY_DEFAULT_LIMIT;
  if (!/^[1-9]\d{0,8}$/.test(raw)) {
    throw new DebugEntityLimitError(`DEBUG_ENTITY_LIMIT_INVALID:${raw.slice(0, 32)}`);
  }
  return Math.min(DEBUG_ENTITY_MAX_LIMIT, Number(raw));
};

export const getDebugEntityEntries = (input: {
  requestUrl: URL;
  relayStore: RelayStore;
  hubChildren: HubChild[];
  /** Already parsed with parseDebugEntityLimit, so a malformed limit is the caller's 400. */
  limit: number;
  serverTime?: number;
}): DebugEntityEntry[] => {
  const { requestUrl, relayStore, hubChildren, limit } = input;
  const serverTime = input.serverTime ?? Date.now();
  const q = (requestUrl.searchParams.get('q') || '').trim().toLowerCase();
  const onlineOnly = requestUrl.searchParams.get('online') === 'true';

  const entities = new Map<string, DebugEntityEntry>();

  for (const [entityId, entry] of relayStore.gossipProfiles.entries()) {
    const profile = entry.profile || {};
    const runtimeId = typeof profile.runtimeId === 'string' ? profile.runtimeId : undefined;
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    const metadata =
      profile?.metadata && typeof profile.metadata === 'object'
        ? profile.metadata as Record<string, unknown>
        : {};
    const isHub = profile?.metadata?.isHub === true;
    const name =
      typeof profile?.name === 'string' && profile.name.trim().length > 0
        ? profile.name.trim()
        : entityId;
    const online = normalizedRuntimeId ? relayStore.clients.has(normalizedRuntimeId) : false;
    entities.set(entityId.toLowerCase(), {
      entityId,
      runtimeId: normalizedRuntimeId || runtimeId,
      name,
      isHub,
      online,
      lastUpdated: Number(profile?.lastUpdated || entry.timestamp || 0),
      accounts: Array.isArray(profile?.accounts) ? profile.accounts : [],
      publicAccounts: Array.isArray(profile?.publicAccounts) ? profile.publicAccounts : [],
      metadata,
    });
  }

  // A gossip connection cannot override the health of a managed process.
  const onlineManaged = new Set<string>();
  for (const child of hubChildren) {
    const primaryEntityId = String(child.lastInfo?.entityId || child.lastHealth?.entityId || '').trim();
    const hubEntities = child.lastInfo?.hubEntities?.length
      ? child.lastInfo.hubEntities
      : [{
        entityId: primaryEntityId,
        name: child.name,
      }];
    const runtimeId = String(child.lastInfo?.runtimeId || child.lastHealth?.runtimeId || '') || undefined;
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    const available = hubProcessAvailable(child);
    const connected = Boolean(normalizedRuntimeId) && relayStore.clients.has(normalizedRuntimeId);
    for (const entry of hubEntities) {
      const entityId = String(entry?.entityId || '').trim();
      if (!entityId) continue;
      const entryIsHub = entry?.isHub !== false;
      const key = entityId.toLowerCase();
      if (onlineManaged.has(key)) continue;
      // Until the first poll only an Entity announced on this Hub's own socket is online.
      const online = available && (Boolean(child.lastHealth) ||
        (connected && normalizeRuntimeId(relayStore.gossipProfiles.get(key)?.profile?.runtimeId) === normalizedRuntimeId));
      if (online) onlineManaged.add(key);
      const existing = entities.get(key);
      entities.set(key, {
        entityId,
        runtimeId: normalizedRuntimeId || runtimeId || existing?.runtimeId,
        name: String(entry?.name || existing?.name || child.name || entityId).trim(),
        isHub: entryIsHub,
        online,
        lastUpdated: Math.max(existing?.lastUpdated || 0, serverTime),
        accounts: existing?.accounts || [],
        publicAccounts: existing?.publicAccounts || [],
        metadata: {
          ...(existing?.metadata || {}),
          isHub: entryIsHub,
          ...buildJurisdictionMetadata({
            name: entry?.jurisdictionName,
            chainId: entry?.chainId,
            depositoryAddress: entry?.depositoryAddress,
            entityRegistryAddress: entry?.entityRegistryAddress,
          }),
        },
      });
    }
  }

  return Array.from(entities.values())
    .filter((entity) => {
      if (onlineOnly && !entity.online) return false;
      if (!q) return true;
      const blob = `${entity.entityId} ${entity.runtimeId || ''} ${entity.name}`.toLowerCase();
      return blob.includes(q);
    })
    .sort((left, right) => (right.lastUpdated || 0) - (left.lastUpdated || 0))
    .slice(0, limit);
};
