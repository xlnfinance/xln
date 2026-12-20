/**
 * Process-local profile dissemination and route discovery.
 *
 * Profile schema, canonicalization and certification belong to Entity and are
 * imported here. Networking owns only the live cache and transport-facing
 * graph. This direction keeps deterministic Entity admission independent from
 * process-local networking.
 */
import { logDebug } from '../../../support/logger';
import { buildNetworkGraph } from '../../../pathfinding/graph';
import { PathFinder, type PaymentRoute } from '../../../pathfinding/pathfinding';
import { canonicalizeProfile, isHubProfile, type Profile } from '../../../entity/profile';
import {
  computeJurisdictionGossipHash,
  decodeJurisdictionGossipAnnouncement,
  jurisdictionGossipScopeIsFull,
  type JurisdictionGossipAnnouncement,
} from '../../../protocol/gossip-announcement';

export interface GossipLayer {
  profiles: Map<string, Profile>;
  jurisdictions: Map<string, JurisdictionGossipAnnouncement>;
  announce: (profile: Profile) => void;
  announceJurisdiction: (announcement: JurisdictionGossipAnnouncement, officialFoundationSignerId?: string) => boolean;
  /** O(1) canonical profile lookup; hot routing must never copy+scan the cache. */
  getProfile: (entityId: string) => Profile | undefined;
  /** O(1) direct transport lookup by authenticated Runtime id. */
  getProfileByRuntimeId: (runtimeId: string) => Profile | undefined;
  /** Live transport index. Detached wallet views do not participate in peer admission. */
  getEntityIdsByRuntimeId?: (runtimeId: string) => Iterable<string>;
  getProfiles: () => Profile[];
  getJurisdictions: () => JurisdictionGossipAnnouncement[];
  getHubs: () => Profile[];
  setProfiles?: (incoming: Iterable<Profile>) => void;
  getNetworkGraph: () => {
    findPaths: (
      source: string,
      target: string,
      amount?: bigint,
      tokenId?: number,
      fundingAccountId?: string,
      firstHopMaxCapacity?: (nextHop: string) => bigint,
    ) => Promise<PaymentRoute[]>;
  };
}

type GossipLayerOptions = {
  onAnnounce?: (profile: Profile) => void;
  getLiveProfiles?: () => Profile[];
  officialFoundationSignerId?: string;
};

const normalizeRuntimeIdKey = (value: string): string =>
  String(value || '').trim().toLowerCase();

const installGossipProfile = (
  profiles: Map<string, Profile>,
  runtimeProfiles: Map<string, Map<string, Profile>>,
  options: GossipLayerOptions,
  profile: Profile,
  publish: boolean,
): void => {
  logDebug('GOSSIP', `📢 gossip.announce INPUT: ${profile.entityId.slice(-4)} accounts=${profile.accounts.length}`);
  const normalized = canonicalizeProfile(profile);
  const existing = profiles.get(normalized.entityId);
  const newTimestamp = normalized.lastUpdated;
  const existingTimestamp = existing?.lastUpdated || 0;
  const shouldUpdate =
    !existing ||
    newTimestamp > existingTimestamp ||
    (newTimestamp === existingTimestamp &&
      (existing.runtimeId !== normalized.runtimeId ||
        existing.entityEncryptionPublicKey !== normalized.entityEncryptionPublicKey ||
        existing.accounts.length !== normalized.accounts.length));
  if (!shouldUpdate) {
    logDebug('GOSSIP', `📡 Gossip REJECTED: ${profile.entityId.slice(-4)} ts=${newTimestamp}<=${existingTimestamp}`);
    return;
  }
  if (publish) options.onAnnounce?.(normalized);
  if (existing?.runtimeId) {
    const previousRuntimeId = normalizeRuntimeIdKey(existing.runtimeId);
    const previousRuntimeProfiles = runtimeProfiles.get(previousRuntimeId);
    previousRuntimeProfiles?.delete(existing.entityId);
    if (previousRuntimeProfiles?.size === 0) runtimeProfiles.delete(previousRuntimeId);
  }
  profiles.set(normalized.entityId, normalized);
  if (normalized.runtimeId) {
    const runtimeId = normalizeRuntimeIdKey(normalized.runtimeId);
    const byEntity = runtimeProfiles.get(runtimeId) ?? new Map<string, Profile>();
    byEntity.set(normalized.entityId, normalized);
    runtimeProfiles.set(runtimeId, byEntity);
  }
  logDebug(
    'GOSSIP',
    `📡 Gossip SAVED: ${profile.entityId.slice(-4)} ts=${newTimestamp} accounts=${normalized.accounts.length}`,
  );
};

export function createGossipLayer(options: GossipLayerOptions = {}): GossipLayer {
  const profiles = new Map<string, Profile>();
  const jurisdictions = new Map<string, JurisdictionGossipAnnouncement>();
  const runtimeProfiles = new Map<string, Map<string, Profile>>();

  const announce = (profile: Profile): void =>
    installGossipProfile(profiles, runtimeProfiles, options, profile, true);
  const getProfiles = (): Profile[] => Array.from(profiles.values());
  const getProfile = (entityId: string): Profile | undefined =>
    profiles.get(normalizeRuntimeIdKey(entityId));
  const getProfileByRuntimeId = (runtimeId: string): Profile | undefined => {
    const candidates = runtimeProfiles.get(normalizeRuntimeIdKey(runtimeId));
    if (!candidates) return undefined;
    let first: Profile | undefined;
    for (const candidate of candidates.values()) {
      first ??= candidate;
      if (isHubProfile(candidate)) return candidate;
    }
    return first;
  };
  const announceJurisdiction = (
    value: JurisdictionGossipAnnouncement,
    officialFoundationSignerId = options.officialFoundationSignerId,
  ): boolean => {
    const announcement = decodeJurisdictionGossipAnnouncement(value, officialFoundationSignerId);
    const id = computeJurisdictionGossipHash(announcement);
    if (jurisdictions.has(id)) return false;
    if (jurisdictionGossipScopeIsFull(jurisdictions.values(), announcement.scope)) {
      throw new Error('JURISDICTION_GOSSIP_RECORD_CAP_EXCEEDED');
    }
    jurisdictions.set(id, announcement);
    return true;
  };
  const getJurisdictions = (): JurisdictionGossipAnnouncement[] => Array.from(jurisdictions.values());
  const getHubs = (): Profile[] => getProfiles().filter(isHubProfile);
  const setProfiles = (incoming: Iterable<Profile>): void => {
    profiles.clear();
    runtimeProfiles.clear();
    // Snapshot hydration reconstructs the live cache. It must not re-publish
    // every already-durable profile through the external persistence callback.
    for (const profile of incoming) installGossipProfile(profiles, runtimeProfiles, options, profile, false);
  };
  const getNetworkGraph = () => ({
    findPaths: async (
      source: string,
      target: string,
      amount?: bigint,
      tokenId = 1,
      fundingAccountId?: string,
      firstHopMaxCapacity?: (nextHop: string) => bigint,
    ) => {
      const graphProfiles = new Map(profiles);
      for (const liveProfile of options.getLiveProfiles?.() || []) {
        graphProfiles.set(liveProfile.entityId, canonicalizeProfile(liveProfile));
      }
      const finder = new PathFinder(
        buildNetworkGraph(
          graphProfiles,
          tokenId,
          fundingAccountId ? { sourceEntityId: source, accountId: fundingAccountId } : undefined,
        ),
      );
      return finder.findRoutes(source, target, amount ?? 1n, tokenId, 100, fundingAccountId, firstHopMaxCapacity);
    },
  });

  return {
    profiles,
    jurisdictions,
    announce,
    announceJurisdiction,
    getProfile,
    getProfileByRuntimeId,
    getEntityIdsByRuntimeId: id => runtimeProfiles.get(normalizeRuntimeIdKey(id))?.keys() ?? [],
    getProfiles,
    getJurisdictions,
    getHubs,
    setProfiles,
    getNetworkGraph,
  };
}
