/**
 * Process-local profile dissemination and route discovery.
 *
 * Profile schema, canonicalization and certification belong to Entity and are
 * imported here. Networking owns only the live cache and transport-facing
 * graph. This direction keeps deterministic Entity admission independent from
 * process-local networking.
 */
import { LIMITS } from '../../../config/constants';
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
  /** Installs a profile that is already on disk, so nothing is published or written back. */
  restoreProfile: (profile: Profile) => void;
  /**
   * Whether the list takes this profile; a full list first drops the ones heard from longest ago. Only for
   * a verified profile, or anyone could push out the others. `announce` skips a profile that has no room.
   */
  makeRoom: (profile: Profile) => boolean;
  /** Forgets the profiles of one Runtime, or all of them, in memory only. */
  clearProfiles: (runtimeId?: string) => void;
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
      firstHopCapacity?: (nextHop: string) => bigint,
    ) => Promise<PaymentRoute[]>;
  };
}

type GossipLayerOptions = {
  /** Takes one view of the state for a pass over the list: Entities that the state or an output still names. */
  viewReferencedEntities?: () => (entityId: string) => boolean;
  hasOpenSession?: (runtimeId: string) => boolean;
  /** The list dropped this profile; its route and its row on disk go with it. */
  onEvict?: (entityId: string) => void;
  onAnnounce?: (profile: Profile) => void;
  getLiveProfiles?: () => Profile[];
  officialFoundationSignerId?: string;
};

const normalizeRuntimeIdKey = (value: string): string =>
  String(value || '').trim().toLowerCase();

type ProfileTables = {
  readonly profiles: Map<string, Profile>;
  /** The same profiles by Runtime. */
  readonly runtimeProfiles: Map<string, Map<string, Profile>>;
  /** The Entities that may leave, the one heard from longest ago first. */
  readonly heard: Set<string>;
  /** The Entities that were still needed when a pass read them. No list holds an Entity twice. */
  readonly kept: Set<string>;
};

const removeProfile = ({ profiles, runtimeProfiles, heard, kept }: ProfileTables, entityId: string): void => {
  const runtimeId = normalizeRuntimeIdKey(profiles.get(entityId)?.runtimeId ?? '');
  const ofRuntime = runtimeProfiles.get(runtimeId);
  ofRuntime?.delete(entityId);
  if (ofRuntime?.size === 0) runtimeProfiles.delete(runtimeId);
  profiles.delete(entityId);
  heard.delete(entityId);
  kept.delete(entityId);
};

const EVICTION_WINDOW = 64;

const readWindow = ({ profiles }: ProfileTables, order: ReadonlySet<string>): [string, Profile][] => {
  const window: [string, Profile][] = [];
  for (const entityId of order) {
    const profile = profiles.get(entityId);
    if (!profile) throw new Error(`GOSSIP_PROFILE_ORDER_MISMATCH:${entityId}`);
    if (window.push([entityId, profile]) === EVICTION_WINDOW) break;
  }
  return window;
};

type IsNeeded = (entityId: string, profile: Profile) => boolean;

/** Drops from the oldest profiles that nothing here needs, wallets before hubs. Their Runtimes announce them again. */
const evictFromWindow = (tables: ProfileTables, options: GossipLayerOptions, isNeeded: IsNeeded): void => {
  const evict = (entityId: string): void => {
    removeProfile(tables, entityId);
    options.onEvict?.(entityId);
  };
  let wallets = 0;
  let oldestHub: string | undefined;
  for (const [entityId, profile] of readWindow(tables, tables.heard)) {
    const needed = isNeeded(entityId, profile);
    if (!needed && !isHubProfile(profile)) {
      evict(entityId);
      wallets += 1;
      continue;
    }
    if (!needed) oldestHub ??= entityId;
    // The next window looks further.
    tables.heard.delete(entityId);
    (needed ? tables.kept : tables.heard).add(entityId);
  }
  if (wallets === 0 && oldestHub) evict(oldestHub);
};

const isFull = ({ profiles }: ProfileTables): boolean => profiles.size >= LIMITS.MAX_GOSSIP_PROFILES;

/**
 * A pass goes on until there is room, so a newcomer is refused only when nothing is known to be able to leave.
 * A needed profile leaves the order when a pass reads it, and each newcomer asks about one window of the needed
 * ones again. So a long pass is paid once, and a stranger's profile costs a few windows however full the list is.
 */
const evictOldestProfiles = (tables: ProfileTables, options: GossipLayerOptions): void => {
  if (!isFull(tables)) return;
  const isReferenced = options.viewReferencedEntities?.() ?? (() => false);
  // A session needs one route of its Runtime. All of them would let a few strangers own the list.
  const isFirstRoute = (entityId: string, { runtimeId }: Profile): boolean =>
    tables.runtimeProfiles.get(normalizeRuntimeIdKey(runtimeId))?.keys().next().value === entityId;
  const isNeeded: IsNeeded = (entityId, profile) => isReferenced(entityId)
    || (isFirstRoute(entityId, profile) && options.hasOpenSession?.(profile.runtimeId) === true);
  for (const [entityId, profile] of readWindow(tables, tables.kept)) {
    tables.kept.delete(entityId);
    (isNeeded(entityId, profile) ? tables.kept : tables.heard).add(entityId);
  }
  while (tables.heard.size > 0 && isFull(tables)) evictFromWindow(tables, options, isNeeded);
};

const makeRoomForProfile = (tables: ProfileTables, options: GossipLayerOptions, profile: Profile): boolean => {
  if (tables.profiles.has(profile.entityId)) return true;
  const ofRuntime = tables.runtimeProfiles.get(normalizeRuntimeIdKey(profile.runtimeId))?.size ?? 0;
  if (!isFull(tables) && ofRuntime < LIMITS.MAX_GOSSIP_PROFILES_PER_RUNTIME) return true;
  if (options.viewReferencedEntities?.()(profile.entityId)) {
    evictOldestProfiles(tables, options);
    return true;
  }
  if (ofRuntime >= LIMITS.MAX_GOSSIP_PROFILES_PER_RUNTIME) return false;
  evictOldestProfiles(tables, options);
  // A connected newcomer always gets its first route: strangers with many sessions cannot close the node to it.
  return !isFull(tables) || (ofRuntime === 0 && options.hasOpenSession?.(profile.runtimeId) === true);
};

const installGossipProfile = (
  tables: ProfileTables,
  options: GossipLayerOptions,
  profile: Profile,
  publish: boolean,
): void => {
  const { profiles, runtimeProfiles, heard, kept } = tables;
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
  if (!makeRoomForProfile(tables, options, normalized)) {
    logDebug('GOSSIP', `📡 Gossip FULL: ${profile.entityId.slice(-4)}`);
    return;
  }
  if (publish) options.onAnnounce?.(normalized);
  if (existing && normalizeRuntimeIdKey(existing.runtimeId) !== normalizeRuntimeIdKey(normalized.runtimeId)) {
    const previousRuntimeId = normalizeRuntimeIdKey(existing.runtimeId);
    const previousRuntimeProfiles = runtimeProfiles.get(previousRuntimeId);
    previousRuntimeProfiles?.delete(existing.entityId);
    if (previousRuntimeProfiles?.size === 0) runtimeProfiles.delete(previousRuntimeId);
  }
  profiles.set(normalized.entityId, normalized);
  kept.delete(normalized.entityId);
  heard.delete(normalized.entityId);
  heard.add(normalized.entityId);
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
  const tables: ProfileTables = { profiles, runtimeProfiles, heard: new Set(), kept: new Set() };

  const announce = (profile: Profile): void => installGossipProfile(tables, options, profile, true);
  const restoreProfile = (profile: Profile): void => installGossipProfile(tables, options, profile, false);
  const clearProfiles = (runtimeId?: string): void => {
    const cleared = runtimeId ? runtimeProfiles.get(normalizeRuntimeIdKey(runtimeId))?.keys() : profiles.keys();
    for (const entityId of [...cleared ?? []]) removeProfile(tables, entityId);
  };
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
    const next = [...incoming];
    clearProfiles();
    // Snapshot hydration reconstructs the live cache. It must not re-publish
    // every already-durable profile through the external persistence callback.
    for (const profile of next) restoreProfile(profile);
  };
  const getNetworkGraph = () => ({
    findPaths: async (
      source: string,
      target: string,
      amount?: bigint,
      tokenId = 1,
      fundingAccountId?: string,
      firstHopCapacity?: (nextHop: string) => bigint,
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
      return finder.findRoutes(source, target, amount ?? 1n, tokenId, 100, fundingAccountId, firstHopCapacity);
    },
  });

  return {
    profiles,
    jurisdictions,
    announce,
    restoreProfile,
    makeRoom: profile => makeRoomForProfile(tables, options, profile),
    clearProfiles,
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
