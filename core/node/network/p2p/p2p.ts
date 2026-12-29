import { getErrorCode } from '../../../protocol/errors/coded-error';
import { FailureDispositionError, retryFailure } from '../../../protocol/errors/failure-taxonomy';
/**
 * P2P is a dumb encrypted transport. Replay protection and tx validity belong
 * to entity/account consensus; this layer only authenticates runtime sockets,
 * verifies signed gossip profiles, and hands envelopes to an open transport.
 * Delivery is attempted exactly once through the route selected from the
 * authenticated profile. This adapter never retries an Account envelope and
 * never sends the same bytes through a second transport: an asynchronous
 * reject on the first route would otherwise turn route substitution into silent loss
 * or a duplicate financial input. Bilateral Account consensus is the only
 * delivery-completion protocol.
 */

import type { RuntimeReplica, RoutedEntityInput, RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import { requestRuntimeLoopWake } from '../../../runtime/mempool/input-queue';
import { canonicalizeProfile, parseProfile, type Profile } from '../../../entity/profile';
import { RuntimeWsClient } from './ws-client';
import { canonicalizeRuntimeWsAudience, directRuntimeWsAudience, makeMessageId } from './ws-protocol';
import { buildLocalEntityProfile } from './gossip/helper';
import { extractEntityId } from '../../../protocol/identity';
import { buildEntityProfileDescriptor } from '../../../entity/profile/profile-descriptor';
import { getEntityReplicaById } from '../../../entity/replica/replica-lookup';
import {
  computeProfileHash,
  signProfileRuntimeRoute,
  verifyProfileSignature,
} from '../../../entity/profile/profile-signing';
import { hasCurrentBoardProfileRouteAuthority } from './gossip/local-profile-lifecycle';
import { inspectHankoForHash } from '../../../hanko/signing';
import { deriveEncryptionKeyPair, hexToPubKey, type P2PKeyPair } from '../../../protocol/crypto/p2p-crypto';
import { asFailFastPayload, failfastAssert } from './failfast';
import { normalizeRuntimeId, isRuntimeId } from './auth/runtime-id';
import { compareStableText, safeStringify } from '../../../protocol/serialization';
import { applyTransportPeerFailurePolicy } from './transport-peer-failure-policy';
import { traceAccountDeliveryHop } from '../../../support/performance/account-delivery-trace';
import {
  DEFAULT_GOSSIP_BATCH_LIMIT,
  decodeGossipProfileBatchRequest,
  selectProfileBatch,
  DEFAULT_GOSSIP_ROUTE_TO_ROUTES,
  MAX_GOSSIP_ROUTE_TO_ROUTES,
  MAX_GOSSIP_IDS_DEPTH,
  encodeRouteToRequest,
  type GossipRouteToRequest,
  type GossipProfileBatchRequest,
} from './gossip/profile-batch';
import { createStructuredLogger, shortId } from '../../../support/logger';
import { getEffectiveEntityInputTxs } from '../../../entity/consensus/output/envelope';
import {
  crossJurisdictionRouteProfileEntityIds,
  extractCrossJurisdictionRouteFromTx,
} from '../../../extensions/cross-j/boundary';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import {
  isBrowserDirectWsEndpointAllowed,
  isSameWsUrlList,
  normalizeOptionalWsUrl,
  sameWsUrl,
  uniqueTransportValues,
} from './p2p-endpoints';
import {
  deliveryAccepted,
  deliveryDeferred,
  deliveryFailure,
  isDeliveryDelivered,
  type DeliveryResult,
} from '../../../protocol/payments/delivery-result';
import {
  assertRuntimeEntityInputsEnvelopeSource,
  signRuntimeEntityInputsEnvelope,
} from '../../../runtime/admit/entity-input-envelope-auth.ts';
import { remoteBoardSeatEntityIds } from '../../../runtime/delivery/topology/board-seat';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import {
  decodeJurisdictionGossipAnnouncement,
  MAX_JURISDICTION_GOSSIP_BATCH_RECORDS,
  type JurisdictionGossipAnnouncement,
} from '../../../protocol/gossip-announcement';

const DEFAULT_RELAY_URL = 'wss://xln.finance/relay';
const p2pLog = createStructuredLogger('p2p');

/** `missIsRetried`: the requester asks again on a miss, so the miss is logged at debug, not warned. */
export type GossipProfileFetchOptions = { missIsRetried?: boolean };
const MIN_GOSSIP_POLL_MS = 250;
const SLOW_BROWSER_TIMER_MS = 32;
const REDIAL_FIRST_PAUSE_MS = 1_000;
const REDIAL_MAX_PAUSE_MS = 30_000;

type Redial = {
  attempt: number;
  nextAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** When the last session signed in. A short session keeps the longer pause. */
  openedAt: number | null;
  /** The relay refused the last try because it still holds an earlier session of this Runtime. */
  olderSessionOpen: boolean;
};

const relayRedialKey = (url: string): string => `relay:${url}`;
const directRedialKey = (runtimeId: string): string => `direct:${runtimeId}`;

/**
 * The other side still holds an older session of this Runtime. That is no fault of either side: after
 * sleep or a network change the old connection is dead but not yet noticed. The refused session tries again.
 */
const isOlderSessionRefusal = (error: Error): boolean =>
  /^(?:DUPLICATE_RUNTIME_CONNECTION|DIRECT_DUPLICATE_RUNTIME_SESSION):/.test(error.message);

/**
 * Relay transport failures follow the same owner reject policy as direct
 * transport; Account consensus and current WAL retain financial recovery.
 */
export const reportRelayClientError = (
  env: RuntimeReplica,
  relay: string,
  error: Error,
  closeSession: () => void = () => undefined,
): void => {
  // One corrupted envelope or one P2P_REMOTE_REJECTED over the shared relay must
  // never tear down that connection for all honest peers.
  const errorCode = getErrorCode(error);
  if (errorCode === 'P2P_RECIPIENT_OFFLINE') {
    // Nobody did anything wrong: the other device is closed. Its next readiness edge repeats
    // what Account and board consensus still hold for it.
    env.warn?.('network', 'WS_RELAY_PEER_OFFLINE', { relay, error: error.message });
    return;
  }
  if (errorCode === 'WS_UNEXPECTED_CLOSE' || isOlderSessionRefusal(error)) {
    // A relay restart is not a fault of this Runtime. Retire only the session; a new one repeats the rest.
    env.warn?.('network', 'WS_RELAY_OFFLINE', { relay, error: error.message });
    closeSession();
    return;
  }
  const isRelayedPeerFault =
    errorCode === 'P2P_INBOUND_ENTITY_INPUT_REJECTED' ||
    errorCode === 'P2P_REMOTE_REJECTED';
  applyTransportPeerFailurePolicy(
    env,
    isRelayedPeerFault ? 'WS_RELAY_PEER_ENVELOPE_REJECTED' : 'WS_RELAY_FATAL',
    { relay, error: error.message },
    isRelayedPeerFault ? () => undefined : closeSession,
  );
};

const describeInvalidProfileSignature = async (
  profile: Profile,
  result: Awaited<ReturnType<typeof verifyProfileSignature>>,
): Promise<Record<string, unknown>> => {
  const hanko = String(profile.metadata.profileHanko);
  let recoveredAddresses: string[];
  let reconstructedBoardHash: string | undefined;
  try {
    const details = await inspectHankoForHash(hanko, String(result.hash || '0x'));
    recoveredAddresses = details.recoveredAddresses.slice(0, 8);
    reconstructedBoardHash = details.claims[0]?.reconstructedBoardHash;
  } catch (error) {
    recoveredAddresses = [`inspect_failed:${(error as Error).message}`.slice(0, 200)];
  }
  return {
    entity: shortId(profile.entityId),
    reason: result.reason,
    hash: result.hash ? `${result.hash.slice(0, 18)}..` : undefined,
    signerId: result.signerId,
    hanko: `${hanko.slice(0, 30)}..`,
    entityPublicKey: `${profile.entityEncryptionPublicKey.slice(0, 20)}..`,
    recoveredAddresses,
    reconstructedBoardHash,
    runtimeId: profile.runtimeId,
    name: profile.name,
  };
};

export const reportDirectClientError = (
  env: RuntimeReplica,
  endpoint: string,
  targetRuntimeId: string,
  error: Error,
  closeSession: () => void = () => undefined,
): void => {
  if (env.infrastructure?.persistenceQuiescing === true) {
    env.warn?.('network', 'WS_DIRECT_QUIESCE_CLOSE', {
      endpoint,
      targetRuntimeId,
      error: error.message,
    });
    return;
  }
  if (getErrorCode(error) === 'WS_UNEXPECTED_CLOSE' || isOlderSessionRefusal(error)) {
    // A peer process can disappear after authentication. Retire only this
    // session; the committed outbox and Account duplicate rules own replay.
    env.warn?.('network', 'WS_DIRECT_PEER_OFFLINE', {
      endpoint,
      targetRuntimeId,
      error: error.message,
    });
    closeSession();
    return;
  }
  applyTransportPeerFailurePolicy(
    env,
    'WS_DIRECT_FATAL',
    { endpoint, targetRuntimeId, error: error.message },
    closeSession,
  );
};

export type P2PGossipSet = 'default' | 'hubs';

export type P2PConfig = {
  relayUrls?: string[];
  advertisedRelayUrls?: string[];
  wsUrl?: string | null;
  seedRuntimeIds?: string[];
  runtimeId?: string;
  signerId?: string;
  advertiseEntityIds?: string[];
  gossipPollMs?: number;
  /**
   * Which profile set the periodic poll pulls. Runtimes hosting hubs pull
   * 'default' (everything the relay knows); user runtimes pull 'hubs' and
   * discover everything else on demand (ids / routeTo). Nothing is pushed.
   */
  gossipSet?: P2PGossipSet;
  /** Re-announce cadence for unchanged local profiles (hubs 15 s, users hourly). */
  profileHeartbeatMs?: number;
};

type InboundEntityInputsOptions = {
  envelopeSourceVerified?: boolean;
  entityInputsValidated?: boolean;
  wireBytes?: number;
};

type RuntimeP2POptions = {
  env: RuntimeReplica;
  runtimeId: string;
  signerId?: string;
  relayUrls?: string[];
  advertisedRelayUrls?: string[];
  wsUrl?: string | null;
  seedRuntimeIds?: string[];
  advertiseEntityIds?: string[];
  gossipPollMs?: number;
  gossipSet?: P2PGossipSet;
  profileHeartbeatMs?: number;
  onEntityInputs: (
    from: string,
    envelope: RuntimeEntityInputsEnvelope,
    timestamp?: number,
    options?: InboundEntityInputsOptions,
  ) => Promise<void> | void;
  onGossipProfiles: (from: string, profiles: Profile[]) => void;
  onGossipJurisdictions?: (from: string, announcements: JurisdictionGossipAnnouncement[]) => void;
  officialFoundationSignerId?: string;
};

type GossipResponsePayload = {
  profiles: Profile[];
  jurisdictions: JurisdictionGossipAnnouncement[];
  cursor?: number;
  hasMore?: boolean;
};

const decodeGossipPayload = (value: unknown): Readonly<{
  profiles: unknown[];
  jurisdictions: unknown[];
  cursor?: number;
  hasMore?: boolean;
}> => {
  const response = requireBoundaryRecord(value, 'P2P_GOSSIP_RESPONSE_INVALID');
  requireExactBoundaryKeys(response, ['profiles', 'jurisdictions'], ['cursor', 'hasMore'], 'P2P_GOSSIP_RESPONSE_FIELDS_INVALID');
  const cursor = response['cursor'];
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || Number(cursor) < 0)) {
    throw new Error('P2P_GOSSIP_RESPONSE_CURSOR_INVALID');
  }
  if (!Array.isArray(response['profiles'])) throw new Error('P2P_GOSSIP_RESPONSE_PROFILES_INVALID');
  if (!Array.isArray(response['jurisdictions'])) throw new Error('P2P_GOSSIP_RESPONSE_JURISDICTIONS_INVALID');
  if (response['profiles'].length > DEFAULT_GOSSIP_BATCH_LIMIT) {
    throw new Error('P2P_GOSSIP_RESPONSE_BATCH_TOO_LARGE');
  }
  if (response['jurisdictions'].length > MAX_JURISDICTION_GOSSIP_BATCH_RECORDS) {
    throw new Error('P2P_GOSSIP_RESPONSE_JURISDICTION_BATCH_TOO_LARGE');
  }
  const hasMore = response['hasMore'];
  if (hasMore !== undefined && (typeof hasMore !== 'boolean' || cursor === undefined)) {
    throw new Error('P2P_GOSSIP_RESPONSE_HAS_MORE_INVALID');
  }
  return {
    profiles: response['profiles'],
    jurisdictions: response['jurisdictions'],
    ...(cursor === undefined ? {} : { cursor: Number(cursor) }),
    ...(hasMore === undefined ? {} : { hasMore }),
  };
};

type GossipRefreshMode = 'incremental' | 'full';
export type EntityInputDeliveryTransport = 'direct' | 'relay';
export type EntityInputDeliveryResult = DeliveryResult & { transport: EntityInputDeliveryTransport };

const normalizeProfileHeartbeatMs = (value: number | undefined, gossipSet: P2PGossipSet): number => {
  const defaultValue = gossipSet === 'default' ? HUB_PROFILE_HEARTBEAT_MS : USER_PROFILE_HEARTBEAT_MS;
  if (value === undefined || !Number.isFinite(value) || value <= 0) return defaultValue;
  return Math.max(1_000, Math.floor(value));
};

const normalizeGossipPollMs = (value: number | undefined): number => {
  if (!Number.isFinite(Number(value))) return GOSSIP_POLL_MS;
  return Math.max(MIN_GOSSIP_POLL_MS, Math.floor(Number(value)));
};

const logSlowBrowserTimer = (label: string, startedAt: number, extra = ''): void => {
  if (typeof window === 'undefined' || typeof performance === 'undefined') return;
  const elapsedMs = performance.now() - startedAt;
  if (elapsedMs < SLOW_BROWSER_TIMER_MS) return;
  // This is latency telemetry, not a transport or consensus fault. Keep it
  // visible without turning ordinary host scheduling jitter into a browser
  // health incident; actual P2P failures use the fail-loud paths below.
  p2pLog.info('perf.slow_timer', {
    label,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    ...(extra ? { extra } : {}),
  });
};

type SanitizedIncomingProfile = {
  profile: Profile | null;
  error: string | null;
};

const sanitizeIncomingProfile = (rawProfile: unknown): SanitizedIncomingProfile => {
  let profile: Profile;
  try {
    profile = parseProfile(rawProfile);
  } catch (error) {
    return {
      profile: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const normalizedRuntimeId = normalizeRuntimeId(profile.runtimeId);
  if (!normalizedRuntimeId) {
    return {
      profile: null,
      error: `P2P_PROFILE_RUNTIME_ID_INVALID: entity=${profile.entityId}`,
    };
  }
  try {
    return {
      profile: {
        ...canonicalizeProfile(profile),
        runtimeId: normalizedRuntimeId,
      },
      error: null,
    };
  } catch (error) {
    return {
      profile: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const p2pDeliveryResult = (
  delivery: DeliveryResult,
  transport: EntityInputDeliveryTransport,
): EntityInputDeliveryResult => ({
  ...delivery,
  transport,
});

const p2pSendFalseDelivery = (transport: EntityInputDeliveryTransport): EntityInputDeliveryResult =>
  p2pDeliveryResult(
    deliveryFailure({
      category: 'TransientRace',
      code: 'P2P_SEND_RETURNED_FALSE',
      message: 'Transport send returned false',
      terminal: false,
    }),
    transport,
  );

const p2pNotDeliveredResult = (transport: EntityInputDeliveryTransport, message: string): EntityInputDeliveryResult =>
  p2pDeliveryResult(
    deliveryFailure({
      category: 'TransientRace',
      code: 'P2P_ENTITY_INPUT_NOT_DELIVERED',
      message,
      terminal: false,
    }),
    transport,
  );

const p2pShouldRefreshGossip = (delivery: DeliveryResult): boolean => delivery.code === 'P2P_NO_PUBKEY';

const normalizeId = (value: string): string => value.toLowerCase();

const directSourceIds = (inputs: readonly RoutedEntityInput[]): string[] =>
  uniqueTransportValues(inputs.flatMap(input => (input.entityTxs ?? []).flatMap(tx =>
    tx.type === 'accountInput' ? [normalizeId(tx.data.fromEntityId)] :
    tx.type === 'runtimeOutput' ? [normalizeId(tx.data.sourceEntityId)] : [])));
const getReplicaSignerId = (replicaKey: string): string => {
  const idx = replicaKey.lastIndexOf(':');
  return idx === -1 ? '' : replicaKey.slice(idx + 1);
};

// Relay push handles normal updates; exact cache misses use bounded on-demand
// requests. This slow reconciliation only repairs missed push notifications.
const GOSSIP_POLL_MS = 60_000;
/** An open wallet dials a restarted hub again within this time: two of its slowest polls. */
const WALLET_RETURN_MS = 2 * GOSSIP_POLL_MS;
// A busy entity re-certifies its routing profile (live capacities) on every
// commit; each announcement costs every peer a full Hanko verification. New
// entities still announce immediately (`announceProfilesForEntitiesNow`);
// refreshes of known profiles coalesce so a peer verifies at most one profile
// per entity per debounce window.
const PROFILE_ANNOUNCE_DEBOUNCE_MS = 1_000;
const HUB_PROFILE_HEARTBEAT_MS = 15_000;
// A user profile changes on every payment (capacities), yet nobody routes
// *through* a user: peers only need its topology (accounts, keys, runtime).
// Capacity-only refreshes therefore go out at most once per heartbeat; a
// topology change still announces at once (debounced like before).
const USER_PROFILE_HEARTBEAT_MS = 3_600_000;
const GOSSIP_FETCH_RETRY_DELAYS_MS = [40, 80, 160];
const GOSSIP_ROUTE_FETCH_RETRY_DELAYS_MS = [60, 120, 240];
const MAX_PENDING_PROFILE_PAGES = 16;
const PROFILE_PAGE_TIMEOUT_MS = 3_000;
// Transport may receive hundreds of envelopes in one Runtime tick. Missing
// profile discovery is external I/O, so collapse the whole tick into one
// bounded relay request instead of creating one gossip exchange per envelope.
const PROFILE_PREFETCH_COALESCE_MS = 10;

/** Routing policy changes publish immediately; ordinary balances use the heartbeat. */
type AnnounceStateTopology = Readonly<{
  accountsKey: string;
  policyKey: string;
  routingKey: string;
}>;

const profileAccountTopology = (profile: Pick<Profile, 'publicAccounts' | 'accounts'>) => [
  profile.publicAccounts,
  profile.accounts.map(account => [
    account.counterpartyId,
    account.domain,
    Object.keys(account.tokenCapacities instanceof Map
      ? Object.fromEntries(account.tokenCapacities)
      : account.tokenCapacities).sort(compareStableText),
  ]),
];

const profileTopologyKey = (profile: Profile): string => safeStringify([
  profile.entityId,
  profile.entityEncryptionPublicKey,
  profile.name,
  profile.runtimeId,
  profile.runtimeEncPubKey,
  profile.wsUrl,
  profile.relays,
  ...profileAccountTopology(profile),
  { ...profile.metadata, profileHanko: undefined },
]);
export class RuntimeP2P {
  private env: RuntimeReplica;
  private runtimeId: string;
  private signerId: string;
  private relayUrls: string[];
  private advertisedRelayUrls: string[];
  private wsUrl: string | null;
  private seedRuntimeIds: string[];
  private advertiseEntityIds: string[] | null;
  private gossipPollMs: number;
  private gossipSet: P2PGossipSet;
  private profileHeartbeatMs: number;
  private lastAnnouncedProfiles = new Map<string, {
    topologyKey: string;
    stateTopology: AnnounceStateTopology | undefined;
    at: number;
  }>();
  private onEntityInputs: (
    from: string,
    envelope: RuntimeEntityInputsEnvelope,
    timestamp?: number,
    options?: InboundEntityInputsOptions,
  ) => Promise<void> | void;
  private onGossipProfiles: (from: string, profiles: Profile[]) => void;
  private onGossipJurisdictions: (from: string, announcements: JurisdictionGossipAnnouncement[]) => void;
  private officialFoundationSignerId: string | undefined;
  private clients: RuntimeWsClient[] = [];
  private directClients = new Map<string, RuntimeWsClient>();
  private localReady = false;
  private readinessListeners = new Set<(runtimeId: string, ready: boolean) => void>();
  /**
   * Last signed route per local entity, keyed by everything the route
   * signature commits except `lastUpdated`. Answering every gossip poll with a
   * freshly timestamped signature made each answer a "newer" profile that every
   * peer had to re-verify (Hanko + route ECDSA); unchanged content re-serves
   * the same signed profile and peers skip it on the timestamp compare.
   */
  private signedLocalProfiles = new Map<string, { key: string; profile: Profile }>();
  /** In-flight route signings keyed by Entity id so concurrent callers share one Profile object. */
  private readonly signingLocalProfiles = new Map<string, { key: string; promise: Promise<Profile> }>();
  private readonly waitingForSourceProfile = new Set<string>();
  /** Profiles already announced per open direct client; cleared when the client retires. */
  private directPublishedProfiles = new Map<RuntimeWsClient, Map<string, Profile>>();
  private directClientUrls = new Map<string, string>();
  private directClientErrors = new Map<string, { at: number; error: string }>();
  private retiringClients = new Map<RuntimeWsClient, { kind: 'relay' | 'direct'; key: string }>();
  /** Lost sessions that wait for a new one. Transport state only, never committed. */
  private readonly redials = new Map<string, Redial>();
  private verifiedProfileRoutes: Map<
    string,
    {
      runtimeId: string;
      runtimeSignerId: string;
      runtimeEncPubKey: string;
      lastUpdated: number;
    }
  >;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private encryptionKeyPair: P2PKeyPair;
  private announceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAnnounceEntities = new Set<string>();
  private profileFetches = new Map<string, Promise<boolean>>();
  private readonly profilePageRequests = new Map<string, {
    client: RuntimeWsClient;
    resolve: (applied: boolean) => void;
  }>();
  private pendingProfilePrefetchIds = new Set<string>();
  private profilePrefetchTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHeartbeatAnnounceAt = 0;
  /** From then on a wallet without a session at the own server is closed. */
  private walletsReturnUntil = Infinity;
  /** Wallets that left the own server before that. */
  private readonly departedWallets = new Set<string>();
  private backgroundIoPaused = false;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly shutdownController = new AbortController();

  constructor(options: RuntimeP2POptions) {
    this.env = options.env;
    failfastAssert(isRuntimeId(options.runtimeId), 'P2P_RUNTIME_ID_INVALID', 'RuntimeP2P runtimeId must be signer EOA');
    this.runtimeId = normalizeRuntimeId(options.runtimeId);
    this.signerId = options.signerId || '1';
    this.relayUrls = uniqueTransportValues(options.relayUrls || [DEFAULT_RELAY_URL]);
    this.advertisedRelayUrls = uniqueTransportValues(
      options.advertisedRelayUrls && options.advertisedRelayUrls.length > 0
        ? options.advertisedRelayUrls
        : this.relayUrls,
    );
    this.wsUrl = normalizeOptionalWsUrl(options.wsUrl);
    this.seedRuntimeIds = uniqueTransportValues(options.seedRuntimeIds || []);
    this.advertiseEntityIds = options.advertiseEntityIds || null;
    this.gossipPollMs = normalizeGossipPollMs(options.gossipPollMs);
    this.gossipSet = options.gossipSet ?? 'hubs';
    this.profileHeartbeatMs = normalizeProfileHeartbeatMs(options.profileHeartbeatMs, this.gossipSet);
    this.onEntityInputs = options.onEntityInputs;
    this.onGossipProfiles = options.onGossipProfiles;
    this.onGossipJurisdictions = options.onGossipJurisdictions ?? (() => {});
    this.officialFoundationSignerId = options.officialFoundationSignerId;
    if (!this.env.infrastructure) this.env.infrastructure = {};
    this.verifiedProfileRoutes = this.env.infrastructure.verifiedProfileRoutes ?? new Map();
    this.env.infrastructure.verifiedProfileRoutes = this.verifiedProfileRoutes;
    const seed = this.env.runtimeSeed;
    if (!seed) {
      throw new Error('P2P_INIT_ERROR: runtimeSeed is required for encryption keypair');
    }
    this.encryptionKeyPair = deriveEncryptionKeyPair(seed);
  }

  matchesIdentity(runtimeId: string, signerId?: string): boolean {
    return this.runtimeId === runtimeId && (!signerId || this.signerId === signerId);
  }

  updateConfig(config: P2PConfig) {
    if (config.seedRuntimeIds) {
      this.seedRuntimeIds = uniqueTransportValues(config.seedRuntimeIds);
    }
    if (Object.prototype.hasOwnProperty.call(config, 'wsUrl')) {
      const nextUrl = normalizeOptionalWsUrl(config.wsUrl);
      if (!sameWsUrl(nextUrl, this.wsUrl)) {
        this.wsUrl = nextUrl;
        this.announceLocalProfiles();
      }
    }
    if (config.advertisedRelayUrls && config.advertisedRelayUrls.length > 0) {
      this.advertisedRelayUrls = uniqueTransportValues(config.advertisedRelayUrls);
    }
    if (config.advertiseEntityIds) {
      this.advertiseEntityIds = config.advertiseEntityIds;
    }
    if (config.gossipSet !== undefined) {
      this.gossipSet = config.gossipSet;
      this.profileHeartbeatMs = normalizeProfileHeartbeatMs(config.profileHeartbeatMs, this.gossipSet);
    } else if (config.profileHeartbeatMs !== undefined) {
      this.profileHeartbeatMs = normalizeProfileHeartbeatMs(config.profileHeartbeatMs, this.gossipSet);
    }
    if (config.gossipPollMs !== undefined) {
      const prevPollMs = this.gossipPollMs;
      this.gossipPollMs = normalizeGossipPollMs(config.gossipPollMs);
      if (!this.pollInterval && !this.backgroundIoPaused) {
        this.startPolling();
      } else if (prevPollMs !== this.gossipPollMs) {
        // Interval changed while polling: restart to apply the new cadence.
        this.stopPolling();
        this.startPolling();
      }
    }
    if (config.relayUrls) {
      const nextUrls = uniqueTransportValues(config.relayUrls);
      if (!isSameWsUrlList(nextUrls, this.relayUrls)) {
        this.updateRelayClients(nextUrls);
      }
    }
    this.announceLocalProfiles();
  }

  private updateRelayClients(nextUrls: string[]): void {
    // Preserve the spelling that owns a live socket and its retry timer.
    const previous = this.relayUrls;
    this.relayUrls = nextUrls.map(url => previous.find(current => sameWsUrl(current, url)) ?? url);
    for (const url of previous) {
      if (this.relayUrls.includes(url)) continue;
      const key = relayRedialKey(url);
      const pending = this.redials.get(key);
      if (pending?.timer) clearTimeout(pending.timer);
      this.redials.delete(key);
    }
    for (const client of this.clients) {
      if (!this.relayUrls.includes(client.getUrl())) this.retireRelayClient(client);
    }
    if (!this.mayDial()) return;
    this.startPolling();
    for (const url of this.relayUrls) {
      if (!this.redials.get(relayRedialKey(url))?.timer) this.redialRelay(url);
    }
  }

  connect() {
    if (this.closing || this.closed) throw new Error('P2P_CONNECT_AFTER_CLOSE');
    this.startPolling();
    if (this.hasRelayConnectionActivity()) return;
    this.closeClients();
    for (const url of this.relayUrls) this.redialRelay(url);
  }

  private dialRelay(url: string): void {
    const runtimeSeed = this.env.runtimeSeed;
    const client = new RuntimeWsClient({
      url,
      runtimeId: this.runtimeId,
      helloAudience: canonicalizeRuntimeWsAudience(url),
      signerId: this.signerId,
      ...(runtimeSeed ? { seed: runtimeSeed } : {}),
      encryptionKeyPair: this.encryptionKeyPair,
      onPeerEncryptionKey: (fromRuntimeId: string, pubKeyHex: string) => {
        this.handlePeerEncryptionKey(fromRuntimeId, pubKeyHex);
      },
      getTargetEncryptionKey: (targetRuntimeId: string) => {
        return this.resolveTargetEncryptionKey(targetRuntimeId);
      },
      onOpen: () => {
        if (this.closing || this.closed || !this.clients.includes(client)) return;
        this.markSessionOpen(relayRedialKey(url));
        this.requestSeedGossip('full');
        // A restored outbox can precede relay authentication. Targeted non-hub
        // profiles need not be in the full seed page.
        this.scheduleProfilePrefetch(this.missingCommittedPeerProfiles());
        this.announceLocalProfiles(true);
        const notifiedRelayPeers = new Set<string>();
        for (const route of this.verifiedProfileRoutes.values()) {
          if (notifiedRelayPeers.has(route.runtimeId) || this.hasDirectPeerEndpoint(route.runtimeId)) continue;
          notifiedRelayPeers.add(route.runtimeId);
          const deliverable = this.canDeliver(route.runtimeId);
          for (const listener of this.readinessListeners) listener(route.runtimeId, deliverable);
        }
      },
      onPeerDeliveryReady: (peerRuntimeId, ready) => {
        if (this.closing || this.closed || !this.clients.includes(client)) return;
        for (const listener of this.readinessListeners) listener(peerRuntimeId, ready);
      },
      signEnvelope: (to, envelope) => signRuntimeEntityInputsEnvelope(this.env, to, envelope),
      onEntityInputs: async (from, envelope, timestamp, sessionAuthenticated, wireBytes) => {
        if (!this.clients.includes(client)) throw new Error('P2P_RELAY_CLIENT_OWNERSHIP_LOST');
        await this.acceptInboundEntityInputs('relay', from, envelope, timestamp, sessionAuthenticated === true, wireBytes);
      },
      onGossipRequest: (from, payload) => {
        if (!this.closing && !this.closed && this.clients.includes(client)) {
          this.handleGossipRequest(from, payload);
        }
      },
      onGossipResponse: (from, payload, inReplyTo) => {
        if (!this.closing && !this.closed && this.clients.includes(client)) {
          void this.handleGossipResponse(from, payload, client, inReplyTo);
        }
      },
      onGossipAnnounce: (from, payload) => {
        if (!this.closing && !this.closed && this.clients.includes(client)) {
          this.handleGossipAnnounce(from, payload);
        }
      },
      onError: error => {
        reportRelayClientError(this.env, url, error, () =>
          this.loseRelayClient(client, isOlderSessionRefusal(error)));
      },
      onInitialConnectClosed: () => this.loseRelayClient(client),
    });
    this.clients.push(client);
    client.connect().catch(error => {
      if (this.closing || this.closed) return;
      this.env.warn('network', 'WS_CONNECT_FAILED', { relay: url, error: error.message });
      this.loseRelayClient(client);
    });
  }

  private loseRelayClient(client: RuntimeWsClient, olderSessionOpen = false): void {
    if (!this.clients.includes(client)) return;
    this.retireRelayClient(client);
    const url = client.getUrl();
    this.scheduleRedial(relayRedialKey(url), () => this.redialRelay(url), olderSessionOpen);
  }

  private redialRelay(url: string): void {
    if (!this.relayUrls.includes(url) || this.clients.some(client => client.getUrl() === url)) return;
    // One Runtime never holds two live sessions: the old socket must be closed before a new one opens.
    const draining = [...this.retiringClients].some(
      ([client, { kind }]) => kind === 'relay' && sameWsUrl(client.getUrl(), url) && !client.isTransportClosed(),
    );
    if (draining) this.scheduleRedial(relayRedialKey(url), () => this.redialRelay(url));
    else this.dialRelay(url);
  }

  private mayDial(): boolean {
    return !this.closing && !this.closed && this.env.infrastructure?.operatorStatus !== 'HALTED_REQUIRES_OPERATOR';
  }

  /**
   * The pause grows to a fixed limit. Its random part keeps all wallets from returning in the same
   * moment after a server restart. The new session announces the profiles and reports each peer as
   * reachable, and that edge repeats the open Account and board messages from the committed state.
   */
  private scheduleRedial(key: string, dial: () => void, olderSessionOpen = false): void {
    if (!this.mayDial()) return;
    const previous = this.redials.get(key);
    if (previous?.timer) return;
    const now = Date.now();
    const openedAt = previous?.openedAt ?? null;
    const wasSteady = openedAt !== null && now - openedAt >= REDIAL_MAX_PAUSE_MS;
    const attempt = wasSteady ? 1 : (previous?.attempt ?? 0) + 1;
    const limit = Math.min(REDIAL_MAX_PAUSE_MS, REDIAL_FIRST_PAUSE_MS * 2 ** Math.min(attempt - 1, 5));
    const pause = Math.ceil(limit * (0.5 + Math.random() / 2));
    const redial: Redial = { attempt, nextAt: now + pause, timer: null, openedAt: null, olderSessionOpen };
    redial.timer = setTimeout(() => {
      redial.timer = null;
      if (this.mayDial()) dial();
    }, pause);
    this.redials.set(key, redial);
  }

  private markSessionOpen(key: string): void {
    const previous = this.redials.get(key);
    if (previous?.timer) clearTimeout(previous.timer);
    this.redials.set(key, {
      attempt: previous?.attempt ?? 0, nextAt: 0, timer: null, openedAt: Date.now(), olderSessionOpen: false,
    });
  }

  close() {
    this.closing = true;
    this.stopActivity();
    this.closeClients();
    this.closeDirectClients();
    this.closed = true;
  }

  closeAndWait(timeoutMs = 1_000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.stopActivity();
    const attempt = this.drainAllClients(timeoutMs).then(() => {
      this.closed = true;
    });
    let tracked: Promise<void>;
    tracked = attempt.catch(error => {
      if (this.closePromise === tracked) this.closePromise = null;
      throw error;
    });
    this.closePromise = tracked;
    return tracked;
  }

  private stopActivity(): void {
    this.shutdownController.abort();
    for (const { timer } of this.redials.values()) if (timer) clearTimeout(timer);
    this.redials.clear();
    for (const request of this.profilePageRequests.values()) request.resolve(false);
    this.stopPolling();
    if (this.announceTimer) {
      clearTimeout(this.announceTimer);
      this.announceTimer = null;
    }
    this.pendingAnnounceEntities.clear();
    if (this.profilePrefetchTimer) {
      clearTimeout(this.profilePrefetchTimer);
      this.profilePrefetchTimer = null;
    }
    this.pendingProfilePrefetchIds.clear();
  }

  private startPolling() {
    if (this.backgroundIoPaused) return;
    if (this.pollInterval) {
      // Already polling
      return;
    }
    // Relay `onOpen` owns the one immediate full bootstrap. This interval is
    // only slow reconciliation; a second 100ms bootstrap timer duplicated the
    // same request on every newly-created Runtime.
    this.pollInterval = setInterval(() => {
      const startedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      this.requestSeedGossip('incremental');
      void this.maybeHeartbeatAnnounce();
      logSlowBrowserTimer('p2p.seed-poll.interval', startedAt);
    }, this.gossipPollMs);
  }

  private async maybeHeartbeatAnnounce(): Promise<void> {
    const client = this.getActiveClient();
    if (!client || !client.isOpen()) return;
    const now = Date.now();
    if (now - this.lastHeartbeatAnnounceAt < this.profileHeartbeatMs) return;
    this.lastHeartbeatAnnounceAt = now;
    await this.announceLocalProfiles();
  }

  private stopPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  /**
   * Freeze periodic gossip/profile traffic while keeping established direct
   * transport sessions alive for an isolated HLT economic window.
   */
  pauseBackgroundIo(): void {
    this.backgroundIoPaused = true;
    this.stopPolling();
    if (this.announceTimer) {
      clearTimeout(this.announceTimer);
      this.announceTimer = null;
    }
    this.pendingAnnounceEntities.clear();
    if (this.profilePrefetchTimer) {
      clearTimeout(this.profilePrefetchTimer);
      this.profilePrefetchTimer = null;
    }
    this.pendingProfilePrefetchIds.clear();
  }

  getQueueState(): {
    targetCount: number;
    totalMessages: number;
    oldestEntryAge: number;
    perTarget: Record<string, number>;
  } {
    const pending = this.env.pendingNetworkOutputs ?? [];
    const perTarget: Record<string, number> = {};
    let oldestTimestamp = Number.POSITIVE_INFINITY;
    for (const output of pending) {
      const targetId = String(output.runtimeId || 'unresolved');
      perTarget[targetId] = (perTarget[targetId] ?? 0) + 1;
      const timestamp = Number(output.sourceRuntimeFrame?.timestamp);
      if (Number.isSafeInteger(timestamp) && timestamp >= 0) {
        oldestTimestamp = Math.min(oldestTimestamp, timestamp);
      }
    }
    return {
      targetCount: Object.keys(perTarget).length,
      totalMessages: pending.length,
      oldestEntryAge: Number.isFinite(oldestTimestamp)
        ? Math.max(0, Number(this.env.state.timestamp ?? oldestTimestamp) - oldestTimestamp)
        : 0,
      perTarget,
    };
  }

  getVerifiedRuntimeRoute(entityId: string): { runtimeId: string; lastUpdated: number } | null {
    const route = this.verifiedProfileRoutes.get(String(entityId || '').toLowerCase());
    return route ? { runtimeId: route.runtimeId, lastUpdated: route.lastUpdated } : null;
  }

  private isSelfRuntimeSpoof(profile: Profile): boolean {
    const key = profile.entityId.toLowerCase();
    const runtimeId = normalizeRuntimeId(profile.runtimeId);
    const localRuntimeId = normalizeRuntimeId(String(this.env.runtimeId || ''));
    if (!localRuntimeId || runtimeId !== localRuntimeId) return false;
    return ![...this.env.state.eReplicas.values()].some(replica => replica.entityId.toLowerCase() === key);
  }

  private rememberVerifiedProfileRoute(profile: Profile, runtimeSignerId: string): boolean {
    const key = profile.entityId.toLowerCase();
    const runtimeId = normalizeRuntimeId(profile.runtimeId);
    // A remote entity signing its own profile with our runtimeId cannot claim
    // local hosting: otherwise remote output planning rebinds to localRuntimeId
    // and halts the victim Runtime on ROUTE_STALE_SELF_HINT.
    if (this.isSelfRuntimeSpoof(profile)) {
      this.env.warn?.('network', 'P2P_PROFILE_SELF_RUNTIME_SPOOF_DROPPED', {
        entityId: profile.entityId,
        runtimeId,
      });
      return false;
    }
    const existing = this.verifiedProfileRoutes.get(key);
    if (existing && existing.lastUpdated >= profile.lastUpdated) return true;
    const wasDeliverable = this.canDeliver(runtimeId);
    const routeBindingChanged = !existing || existing.runtimeId !== runtimeId;
    this.verifiedProfileRoutes.set(key, {
      runtimeId,
      runtimeSignerId,
      runtimeEncPubKey: profile.runtimeEncPubKey,
      lastUpdated: profile.lastUpdated,
    });
    if (!this.env.infrastructure) this.env.infrastructure = {};
    this.env.infrastructure.verifiedProfileRoutes = this.verifiedProfileRoutes;
    const isDeliverable = this.canDeliver(runtimeId);
    if (isDeliverable !== wasDeliverable || (routeBindingChanged && isDeliverable)) {
      for (const listener of this.readinessListeners) listener(runtimeId, isDeliverable);
    }
    // A command between networks may have waited in the outbox for exactly this profile.
    if (this.env.pendingNetworkOutputs?.some(output => output.entityId.toLowerCase() === key)) requestRuntimeLoopWake(this.env);
    return true;
  }

  /** While no relay session is open: the number of tries so far and the time of the next one. */
  getReconnectState(): { attempt: number; nextAt: number; olderSessionOpen: boolean } | null {
    if (this.isConnected()) return null;
    for (const url of this.relayUrls) {
      const redial = this.redials.get(relayRedialKey(url));
      if (redial && redial.openedAt === null) {
        return { attempt: redial.attempt, nextAt: redial.nextAt, olderSessionOpen: redial.olderSessionOpen };
      }
    }
    return null;
  }

  reconnect() {
    this.closeClients();
    this.connect();
  }

  isConnecting(): boolean {
    return this.clients.some(client => client.isConnecting());
  }

  getDirectPeerState(): Array<{
    runtimeId: string;
    endpoint: string;
    open: boolean;
    lastError?: string;
    lastErrorAt?: number;
  }> {
    const rows: Array<{
      runtimeId: string;
      endpoint: string;
      open: boolean;
      lastError?: string;
      lastErrorAt?: number;
    }> = [];
    for (const [runtimeId, client] of this.directClients.entries()) {
      const lastError = this.directClientErrors.get(runtimeId);
      rows.push({
        runtimeId,
        endpoint: this.directClientUrls.get(runtimeId) || client.getUrl(),
        open: client.isOpen(),
        ...(lastError ? { lastError: lastError.error, lastErrorAt: lastError.at } : {}),
      });
    }
    return rows.sort((left, right) => compareStableText(left.runtimeId, right.runtimeId));
  }

  /** The session of a wallet with the own server opened or ended. */
  noteWalletSession(runtimeId: string, open: boolean): void {
    if (open || Date.now() > this.walletsReturnUntil) this.departedWallets.delete(runtimeId);
    else this.departedWallets.add(runtimeId);
  }

  /**
   * Snapshot unverified transport liveness for proposer-owned frame context.
   * The own relay link says nothing about a wallet. A Runtime with a server reaches a wallet only by the
   * session that the wallet opened, and the owner of the server adds the open sessions to this answer.
   * So a wallet without one is closed, except for the time in which open wallets return after a start.
   * Entities of this Runtime need no session, and the send itself dials another hub. Without a server
   * nothing tells a closed wallet from an open one.
   */
  observeOnlineEntityIds(entityIds: readonly string[]): ReadonlySet<string> {
    const online = new Set<string>();
    const relayOpen = this.clients.some(client => client.isOpen());
    const walletsReturned = Boolean(this.env.infrastructure?.directEntityInputsDispatch)
      && Date.now() > this.walletsReturnUntil;
    for (const rawEntityId of entityIds) {
      const entityId = normalizeId(rawEntityId);
      const route = this.verifiedProfileRoutes.get(entityId);
      if (!route) continue;
      const closed = route.runtimeId !== this.runtimeId && !this.hasDirectPeerEndpoint(route.runtimeId)
        && (walletsReturned || this.departedWallets.has(route.runtimeId));
      if (this.directClients.get(route.runtimeId)?.isOpen() || (relayOpen && !closed)) online.add(entityId);
    }
    return online;
  }

  private deliverEntityInputs(
    client: Pick<RuntimeWsClient, 'sendEntityInputsRaw'>,
    targetRuntimeId: string,
    envelope: RuntimeEntityInputsEnvelope,
    ingressTimestamp: number | undefined,
    transport: EntityInputDeliveryTransport,
  ): EntityInputDeliveryResult {
    const sent = client.sendEntityInputsRaw(targetRuntimeId, envelope, ingressTimestamp);
    return sent
      ? p2pDeliveryResult(deliveryAccepted('P2P_ENTITY_INPUT_HANDED_TO_TRANSPORT'), transport)
      : p2pSendFalseDelivery(transport);
  }

  enqueueEntityInputsDelivery(
    targetRuntimeId: string,
    envelope: RuntimeEntityInputsEnvelope,
    ingressTimestamp?: number,
  ): EntityInputDeliveryResult {
    try {
      failfastAssert(
        typeof targetRuntimeId === 'string' && targetRuntimeId.length > 0,
        'P2P_TARGET_RUNTIME_INVALID',
        'targetRuntimeId is required',
      );
      failfastAssert(
        Array.isArray(envelope?.entityInputs),
        'P2P_ENTITY_INPUTS_INVALID',
        'entity_inputs envelope is malformed',
        { targetRuntimeId },
      );
      failfastAssert(
        envelope.entityInputs.length > 0,
        'P2P_ENTITY_INPUTS_INVALID',
        'entity_inputs envelope is empty',
        { targetRuntimeId },
      );
    } catch (error) {
      this.env.warn('network', 'P2P_FAILFAST_REJECT', {
        failfast: asFailFastPayload(error),
      });
      this.sendDebugEvent({
        level: 'error',
        code: 'P2P_FAILFAST_REJECT',
        failfast: asFailFastPayload(error),
      });
      throw error;
    }

    for (const input of envelope.entityInputs) {
      this.prefetchProfilesForInput(input);
    }

    const normalizedTargetRuntimeId = normalizeRuntimeId(targetRuntimeId);
    failfastAssert(!!normalizedTargetRuntimeId, 'P2P_TARGET_RUNTIME_INVALID', 'targetRuntimeId must be signer EOA', {
      targetRuntimeId,
    });
    const primary = this.resolveTransportClient(normalizedTargetRuntimeId);
    traceAccountDeliveryHop('p2p-route', envelope, {
      runtimeId: this.runtimeId,
      targetRuntimeId: normalizedTargetRuntimeId,
      transport: primary.transport,
      clientOpen: primary.client?.isOpen() ?? false,
      directEndpoint: this.getDirectPeerEndpoint(normalizedTargetRuntimeId),
    });
    const transport = primary.transport;
    // Hub endpoints select direct transport. Endpointless users select the
    // authenticated relay and the target key from its verified signed profile.
    if (!this.canDeliver(normalizedTargetRuntimeId)) {
      return p2pDeliveryResult(deliveryDeferred({
        outcome: 'deferred',
        code: transport === 'direct' ? 'P2P_DIRECT_RECIPIENT_NOT_READY' : 'P2P_RELAY_RECIPIENT_NOT_READY',
      }), transport);
    }
    let delivery: EntityInputDeliveryResult | null = null;
    const client = primary.client?.isOpen() ? primary.client : null;
    if (client) {
      try {
        if (transport === 'direct' && !this.prepareDirectSourceProfiles(normalizedTargetRuntimeId, client, envelope)) {
          return p2pDeliveryResult(deliveryDeferred({
            outcome: 'deferred', code: 'P2P_DIRECT_SOURCE_PROFILE_NOT_READY',
          }), transport);
        }
        delivery = this.deliverEntityInputs(
          client,
          normalizedTargetRuntimeId,
          envelope,
          ingressTimestamp,
          transport,
        );
        if (isDeliveryDelivered(delivery)) return delivery;
        this.env.warn('network', 'P2P_SEND_FAILED', {
          targetRuntimeId: normalizedTargetRuntimeId,
          entityIds: envelope.entityInputs.map(input => input.entityId),
          transport,
          delivery,
        });
      } catch (error) {
        if (!(error instanceof FailureDispositionError) || error.disposition !== 'retry') throw error;
        delivery = p2pDeliveryResult(deliveryDeferred({ outcome: 'deferred', code: error.code }), transport);
        if (p2pShouldRefreshGossip(delivery)) this.refreshGossip();
      }
    }

    const finalMessage = delivery?.failure?.message ?? 'No open transport for entity input';
    const finalDelivery = delivery ?? p2pNotDeliveredResult(transport, finalMessage);
    this.sendDebugEvent({
      level: 'error',
      code: 'P2P_ENTITY_INPUT_NOT_DELIVERED',
      message: finalMessage,
      targetRuntimeId: normalizedTargetRuntimeId,
      entityIds: envelope.entityInputs.map(input => input.entityId),
      transport,
      relayConnected: Boolean(this.getActiveClient()),
      directPeers: this.getDirectPeerState(),
      delivery: finalDelivery,
    });
    return finalDelivery;
  }

  requestGossip(runtimeId: string) {
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    if (!normalizedRuntimeId) return;
    const client = this.getActiveClient();
    if (!client) return;
    client.sendGossipRequest(normalizedRuntimeId, {
      set: 'default',
      limit: DEFAULT_GOSSIP_BATCH_LIMIT,
      includeJurisdictions: true,
    } satisfies GossipProfileBatchRequest);
  }

  announceProfilesTo(
    runtimeId: string,
    profiles: Profile[],
  ) {
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    if (!normalizedRuntimeId) return;
    const client = this.getActiveClient();
    if (!client) return;
    client.sendGossipAnnounce(normalizedRuntimeId, {
      profiles,
      jurisdictions: [],
    } satisfies GossipResponsePayload);
  }

  announceJurisdiction(announcement: JurisdictionGossipAnnouncement): boolean {
    this.env.gossip.announceJurisdiction(announcement, this.officialFoundationSignerId);
    const client = this.getActiveClient();
    if (!client) return false;
    return client.sendGossipAnnounce(this.runtimeId, {
      profiles: [],
      jurisdictions: [announcement],
    } satisfies GossipResponsePayload);
  }

  isConnected(): boolean {
    return !!this.getActiveClient();
  }

  getRelayClientCount(): number {
    return this.clients.length;
  }

  private hasRelayConnectionActivity(): boolean {
    return this.clients.some(
      client => client.isOpen() || client.isConnecting(),
    );
  }

  sendDebugEvent(payload: unknown): boolean {
    const client = this.getActiveClient();
    if (!client) return false;
    return client.sendDebugEvent(payload);
  }

  private getActiveClient(): RuntimeWsClient | null {
    if (this.closing || this.closed) return null;
    return this.clients.find(client => client.isOpen()) || null;
  }

  private getActiveDirectClient(runtimeId: string): RuntimeWsClient | null {
    if (this.closing || this.closed) return null;
    const client = this.directClients.get(runtimeId) || null;
    return client && client.isOpen() ? client : null;
  }

  private getDirectClientForRuntime(runtimeId: string): RuntimeWsClient | null {
    return this.getActiveDirectClient(runtimeId);
  }

  prepareDirectRoutes(runtimeIds: readonly string[]): void {
    for (const runtimeId of uniqueTransportValues(runtimeIds.map(normalizeRuntimeId)).sort(compareStableText)) {
      this.ensureDirectClientForRuntime(runtimeId);
    }
  }

  setReady(ready: boolean): void {
    if (typeof ready !== 'boolean') throw new Error('P2P_READINESS_INVALID');
    this.localReady = ready;
    // A start can take minutes. Open wallets return only when it is over.
    if (ready) this.walletsReturnUntil = Math.min(this.walletsReturnUntil, Date.now() + WALLET_RETURN_MS);
    for (const [runtimeId, client] of Array.from(this.directClients.entries())) {
      try {
        client.setReady(ready);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        this.directClientErrors.set(runtimeId, { at: Date.now(), error: cause.message });
        reportDirectClientError(
          this.env,
          client.getUrl(),
          runtimeId,
          cause,
          () => this.loseDirectClient(runtimeId, client),
        );
      }
    }
  }

  canDeliver(runtimeId: string, inputs?: readonly RoutedEntityInput[]): boolean {
    const target = normalizeRuntimeId(runtimeId);
    if (!target || this.closing || this.closed) return false;
    if (!this.hasDirectPeerEndpoint(target)) {
      return this.getActiveClient() !== null && this.resolveTargetEncryptionKey(target) !== null;
    }
    if (!this.directClients.get(target)?.canDeliver()) return false;
    // The first cold send schedules publication. A ready socket alone cannot
    // make progress after that send was deferred for a missing certificate.
    return !inputs || !this.waitingForSourceProfile.size ||
      !directSourceIds(inputs).some(id => this.waitingForSourceProfile.has(id));
  }

  onDeliveryReadyChange(listener: (runtimeId: string, ready: boolean) => void): () => void {
    this.readinessListeners.add(listener);
    return () => { this.readinessListeners.delete(listener); };
  }

  prepareEntityRoutes(entityIds: readonly string[], options?: { prefetchMissing: boolean }): boolean {
    const normalizedEntityIds = uniqueTransportValues(entityIds.map(normalizeId));
    const resolvedRuntimeIds = normalizedEntityIds.map(entityId =>
      normalizeRuntimeId(this.verifiedProfileRoutes.get(entityId)?.runtimeId),
    );
    if (options?.prefetchMissing && this.getActiveClient()) this.scheduleProfilePrefetch(normalizedEntityIds);
    const runtimeIds = uniqueTransportValues(resolvedRuntimeIds);
    this.prepareDirectRoutes(runtimeIds);
    return resolvedRuntimeIds.every(Boolean) && runtimeIds.every(runtimeId => this.canDeliver(runtimeId));
  }

  hasOpenDirectClient(runtimeId: string): boolean {
    return this.directClients.get(normalizeRuntimeId(runtimeId))?.isOpen() === true;
  }

  hasDirectPeerEndpoint(runtimeId: string): boolean {
    return !!this.getDirectPeerEndpoint(runtimeId);
  }

  private resolveTransportClient(runtimeId: string): {
    client: RuntimeWsClient | null;
    transport: 'direct' | 'relay';
  } {
    const hasDirectEndpoint = this.hasDirectPeerEndpoint(runtimeId);
    if (hasDirectEndpoint) {
      this.ensureDirectClientForRuntime(runtimeId);
      const directClient = this.getDirectClientForRuntime(runtimeId);
      // A signed profile with a direct endpoint selects one unambiguous route.
      // Never substitute a relay while that socket handshakes or reconnects:
      // relay admission is asynchronous and may reject after this Runtime has
      // already retired its committed outbox bytes.
      return { client: directClient, transport: 'direct' };
    }
    return {
      client: this.getActiveClient(),
      transport: 'relay',
    };
  }

  private missingCommittedPeerProfiles(): string[] {
    if (this.backgroundIoPaused || this.env.infrastructure?.directEntityInputsDispatch) return [];
    const ids = (this.env.pendingNetworkOutputs ?? [])
      .filter(output => !output.runtimeId || normalizeRuntimeId(output.runtimeId) !== this.runtimeId)
      .map(output => normalizeId(output.entityId));
    const replicas = [...this.env.state.eReplicas.values()];
    const seats = replicas.flatMap(replica => remoteBoardSeatEntityIds(this.env, replica));
    // An Account may wait for an answer with an empty outbox: its frame left before the restart. A verified route
    // raises the edge that sends the frame again, and a profile restored from the disk names no verified route.
    const peers = replicas.flatMap(replica => [...replica.state.accounts.keys()].map(normalizeId));
    return uniqueTransportValues([...ids, ...seats, ...peers]).filter(id => !this.verifiedProfileRoutes.has(id));
  }

  private requestProfileIds(client: RuntimeWsClient, ids: string[], depth = 1): void {
    for (let offset = 0; offset < ids.length; offset += DEFAULT_GOSSIP_BATCH_LIMIT) {
      client.sendGossipRequest(this.runtimeId, {
        ids: ids.slice(offset, offset + DEFAULT_GOSSIP_BATCH_LIMIT),
        ...(depth > 1 ? { depth } : {}),
      } satisfies GossipProfileBatchRequest);
    }
  }

  private requestSeedGossip(mode: GossipRefreshMode = 'incremental') {
    const client = this.getActiveClient();
    if (!client) return;
    const cursor = mode === 'incremental' ? client.gossipCursor ?? 0 : 0;
    const request: GossipProfileBatchRequest = {
      set: this.gossipSet,
      limit: DEFAULT_GOSSIP_BATCH_LIMIT,
      sinceSeq: cursor,
    };
    client.sendGossipRequest(this.runtimeId, request);
  }

  /** A background seed response must never complete a user-requested page. */
  private async requestProfilePage(payload: unknown): Promise<boolean> {
    const client = this.getActiveClient();
    if (!client || this.profilePageRequests.size >= MAX_PENDING_PROFILE_PAGES) return false;
    const id = makeMessageId();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<boolean>(resolve => {
        this.profilePageRequests.set(id, { client, resolve });
        timeout = setTimeout(() => resolve(false), PROFILE_PAGE_TIMEOUT_MS);
        if (!client.sendGossipRequest(this.runtimeId, payload, id)) resolve(false);
      });
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      this.profilePageRequests.delete(id);
    }
  }

  /** One recipient-independent page. Empty ids keep it outside the seed sync cursor. */
  refreshProfileDirectory(): Promise<boolean> {
    return this.requestProfilePage({ set: 'default', ids: [], limit: 256 } satisfies GossipProfileBatchRequest);
  }

  /** Explicit relay discovery waits for one verified page, even on a warm graph.
   * The caller then checks paths against its own committed first-hop capacity.
   * Default discovery retains the existing local-first search and bounded retries.
   */
  async ensureRoutes(
    source: string,
    target: string,
    amount: bigint = 1n,
    tokenId: number = 1,
    maxRoutes: number = DEFAULT_GOSSIP_ROUTE_TO_ROUTES,
    discovery: 'missing' | 'relay' = 'missing',
  ): Promise<boolean> {
    if (this.closing || this.closed) return false;
    const normalizedSource = normalizeId(source);
    const normalizedTarget = normalizeId(target);
    if (!normalizedSource || !normalizedTarget || normalizedSource === normalizedTarget) return false;
    const hasRoute = async (): Promise<boolean> => {
      const routes = await this.env.gossip.getNetworkGraph().findPaths(normalizedSource, normalizedTarget, amount, tokenId);
      return routes.length > 0;
    };
    if (discovery === 'missing' && await hasRoute()) return true;
    const routeKey = `route:${normalizedSource}>${normalizedTarget}:${tokenId}`;
    const key = discovery === 'relay' ? `${routeKey}:relay:${amount}:${maxRoutes}` : routeKey;
    const inFlight = this.profileFetches.get(key);
    if (inFlight) return inFlight;
    const fetch = (async () => {
      const routeTo: GossipRouteToRequest = {
        source: normalizedSource,
        target: normalizedTarget,
        tokenId,
        amount,
        maxRoutes: Math.min(MAX_GOSSIP_ROUTE_TO_ROUTES, Math.max(1, Math.floor(maxRoutes))),
      };
      const payload = { routeTo: encodeRouteToRequest(routeTo) };
      if (discovery === 'relay') return this.requestProfilePage(payload);
      for (const waitMs of GOSSIP_ROUTE_FETCH_RETRY_DELAYS_MS) {
        const client = this.getActiveClient();
        if (!client) return false;
        client.sendGossipRequest(this.runtimeId, payload);
        if (!(await this.waitForActiveDelay(waitMs))) return false;
        if (await hasRoute()) return true;
      }
      this.env.warn('network', 'GOSSIP_ROUTE_MISS', {
        source: normalizedSource,
        target: normalizedTarget,
        tokenId,
        retries: GOSSIP_ROUTE_FETCH_RETRY_DELAYS_MS.length,
      });
      return false;
    })();
    this.profileFetches.set(key, fetch);
    try {
      return await fetch;
    } finally {
      if (this.profileFetches.get(key) === fetch) this.profileFetches.delete(key);
    }
  }

  private collectProfileEntityIdsForInput(input: RoutedEntityInput): string[] {
    const entitiesToCheck = new Set<string>();
    if (input.entityId) entitiesToCheck.add(input.entityId);

    if (input.entityTxs) {
      for (const tx of getEffectiveEntityInputTxs(input)) {
        if (tx.type === 'prepareCrossJurisdictionSwap') {
          const route = extractCrossJurisdictionRouteFromTx(tx);
          if (route) {
            for (const entityId of crossJurisdictionRouteProfileEntityIds(route)) {
              entitiesToCheck.add(entityId);
            }
          }
        }
        if (tx.type === 'accountInput' && tx.data) {
          const accountInput = tx.data as { fromEntityId?: string; toEntityId?: string };
          if (accountInput.fromEntityId) entitiesToCheck.add(accountInput.fromEntityId);
          if (accountInput.toEntityId) entitiesToCheck.add(accountInput.toEntityId);
        }
        if (tx.type === 'openAccount' && tx.data) {
          const openAccount = tx.data as { targetEntityId?: string };
          if (openAccount.targetEntityId) entitiesToCheck.add(openAccount.targetEntityId);
        }
      }
    }

    return Array.from(entitiesToCheck).filter(Boolean);
  }

  private async acceptInboundEntityInputs(
    transport: 'relay' | 'direct',
    from: string,
    envelope: RuntimeEntityInputsEnvelope,
    timestamp: number | undefined,
    sessionAuthenticated: boolean,
    wireBytes: number | undefined,
  ): Promise<void> {
    if (this.closing || this.closed) {
      throw new Error('P2P_INBOUND_RUNTIME_CLOSING:before-admission');
    }
    // Drain witness: the last trace of an inbound bilateral ACK before the
    // deterministic intake. One debug line per envelope, scoped so an HLT run
    // can answer "did the lost ACK reach this runtime's transport at all".
    if (HEAVY_LOGS) {
      console.debug(`[P2P-INBOUND] entity_inputs from=${from.slice(-8)} inputs=${envelope.entityInputs.length}`);
    }
    // Relay authentication never replaces the end-to-end source signature.
    assertRuntimeEntityInputsEnvelopeSource(this.env, from, envelope, transport === 'direct' && sessionAuthenticated);
    const requiredProfileIds = uniqueTransportValues(
      envelope.entityInputs.flatMap(input => this.collectProfileEntityIdsForInput(input)),
    ).filter(entityId => entityId && !this.hasProfileForEntity(entityId));
    this.scheduleProfilePrefetch(requiredProfileIds);
    if (this.closing || this.closed) {
      throw new Error('P2P_INBOUND_RUNTIME_CLOSING:before-runtime-intake');
    }
    await this.onEntityInputs(from, envelope, timestamp, {
      envelopeSourceVerified: true,
      entityInputsValidated: true,
      ...(wireBytes === undefined ? {} : { wireBytes }),
    });
  }

  private prefetchProfilesForInput(input: RoutedEntityInput): void {
    const missingEntities = this.collectProfileEntityIdsForInput(input).filter(
      entityId => !this.hasProfileForEntity(entityId),
    );
    if (missingEntities.length === 0) return;
    this.scheduleProfilePrefetch(missingEntities);
  }

  private scheduleProfilePrefetch(entityIds: readonly string[]): void {
    if (this.closing || this.closed || this.backgroundIoPaused) return;
    this.pendingProfilePrefetchIds ??= new Set<string>();
    for (const entityId of entityIds) {
      const normalized = normalizeId(entityId);
      if (normalized && !this.hasProfileForEntity(normalized)) {
        this.pendingProfilePrefetchIds.add(normalized);
      }
    }
    if (this.pendingProfilePrefetchIds.size === 0 || this.profilePrefetchTimer) return;
    this.profilePrefetchTimer = setTimeout(() => {
      this.profilePrefetchTimer = null;
      void this.flushProfilePrefetch();
    }, PROFILE_PREFETCH_COALESCE_MS);
  }

  private async flushProfilePrefetch(): Promise<void> {
    if (this.closing || this.closed) return;
    const entityIds = Array.from(this.pendingProfilePrefetchIds)
      .filter(entityId => !this.hasProfileForEntity(entityId))
      .sort(compareStableText);
    this.pendingProfilePrefetchIds.clear();
    if (entityIds.length === 0) return;
    try {
      await this.ensureProfiles(entityIds);
    } catch (error) {
      this.env.warn('network', 'P2P_FETCH_PROFILE_FAILED', {
        entityIds: entityIds.length,
        error: (error as Error).message,
      });
    } finally {
      if (this.pendingProfilePrefetchIds.size > 0) {
        this.scheduleProfilePrefetch([]);
      }
    }
  }

  refreshGossip() {
    this.requestSeedGossip('full');
    void this.maybeHeartbeatAnnounce();
  }

  /** Bootstrap may poll quickly while peers are being created; steady state never does. */
  finishBootstrapPolling(): void {
    if (this.gossipPollMs === GOSSIP_POLL_MS) return;
    this.updateConfig({ gossipPollMs: GOSSIP_POLL_MS });
  }

  /** The seed page lists hubs only, so a peer whose Accounts may have changed is asked for by name. */
  async syncProfiles(entityIds: readonly string[] = []): Promise<boolean> {
    const client = this.getActiveClient();
    if (client) this.requestProfileIds(client, entityIds.map(normalizeId));
    return this.fetchProfilesWithRetry([]);
  }

  /** Wait locally for the relay-open seed page; when routing outputs, trigger bounded prefetch for missing peers. */
  async waitForSeedProfiles(
    entityIds: readonly string[],
    timeoutMs: number,
    prefetchMissing = false,
  ): Promise<boolean> {
    const required = uniqueTransportValues(entityIds.map(normalizeId)).filter(Boolean);
    if (required.length === 0) return true;
    const deadline = Date.now() + timeoutMs;
    let prefetchTriggered = false;
    while (Date.now() < deadline) {
      const missing = required.filter(entityId => !this.hasProfileForEntity(entityId));
      if (missing.length === 0) return true;
      if (prefetchMissing && !prefetchTriggered && this.getActiveClient()) {
        prefetchTriggered = true;
        this.scheduleProfilePrefetch(missing);
      }
      if (!(await this.waitForActiveDelay(Math.min(20, Math.max(1, deadline - Date.now()))))) return false;
    }
    return required.every(entityId => this.hasProfileForEntity(entityId));
  }

  /**
   * Drain the incremental seed directory until every required profile arrives.
   * Direct-session readiness does not prove that the peer's separately signed
   * profile announcement has reached the relay yet, so one cursor request can
   * legitimately race the last onboarding wave. Requests stay bounded by the
   * deadline; each response continues its own sequence pagination via hasMore.
   */
  async refreshSeedProfilesAndWait(entityIds: readonly string[], timeoutMs: number): Promise<boolean> {
    const required = uniqueTransportValues(entityIds.map(normalizeId)).filter(Boolean);
    if (required.length === 0) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (required.every(entityId => this.hasProfileForEntity(entityId))) return true;
      if (this.getActiveClient()) this.requestSeedGossip('incremental');
      if (!(await this.waitForActiveDelay(Math.min(250, Math.max(1, deadline - Date.now()))))) return false;
    }
    return required.every(entityId => this.hasProfileForEntity(entityId));
  }

  /** Signed profile plus its canonical direct or relay route; no alternate transport retry. */
  async bootstrapEntityRoutes(entityIds: readonly string[], timeoutMs: number): Promise<boolean> {
    const normalized = uniqueTransportValues(entityIds.map(normalizeId)).filter(Boolean);
    const deadline = Date.now() + timeoutMs;
    if (!(await this.waitForSeedProfiles(normalized, Math.max(1, deadline - Date.now()), true))) return false;
    this.prepareEntityRoutes(normalized);
    while (Date.now() < deadline) {
      if (this.prepareEntityRoutes(normalized)) return true;
      if (!(await this.waitForActiveDelay(Math.min(20, Math.max(1, deadline - Date.now()))))) return false;
    }
    return this.prepareEntityRoutes(normalized);
  }

  /**
   * @param depth neighbourhood levels to pull with the ids (1..3): 2 brings the
   * targets' publicAccounts peers, 3 the peers of those — enough to see the
   * routes around a target and choose one locally.
   */
  async ensureProfiles(
    entityIds: string[],
    depth: number = 1,
    options: GossipProfileFetchOptions = {},
  ): Promise<boolean> {
    const requestedEntityIds = uniqueTransportValues(entityIds.map(normalizeId)).filter(Boolean);
    if (requestedEntityIds.length === 0) return true;
    const boundedDepth = Math.min(MAX_GOSSIP_IDS_DEPTH, Math.max(1, Math.floor(depth)));
    const missIsRetried = options.missIsRetried === true;
    // A final request never shares a retried one's quiet miss.
    const key = `${boundedDepth}:${missIsRetried ? 'retried' : 'final'}:${[...requestedEntityIds].sort(compareStableText).join(',')}`;
    const inFlight = this.profileFetches.get(key);
    if (inFlight) return inFlight;
    const fetch = this.ensureProfilesUncoalesced(requestedEntityIds, boundedDepth, missIsRetried);
    this.profileFetches.set(key, fetch);
    try {
      return await fetch;
    } finally {
      if (this.profileFetches.get(key) === fetch) this.profileFetches.delete(key);
    }
  }

  /**
   * Admit profiles fetched by another Runtime in the same process. This only
   * shares public transport bytes: every receiving Runtime still runs the
   * canonical sanitizer, Entity Hanko verification and Runtime-route
   * signature verification before installing anything in its own RAM cache.
   */
  async admitSharedProfiles(profiles: readonly Profile[]): Promise<void> {
    await this.applyIncomingProfiles('process-local-profile-batch', profiles);
  }

  /**
   * Admit one canonical gossip payload received on an authenticated direct
   * Runtime session. Profile Hankos and Runtime-route signatures remain the
   * authority; the socket only proves which live Runtime forwarded the bytes.
   */
  async admitGossipAnnouncement(from: string, payload: unknown): Promise<void> {
    const decoded = decodeGossipPayload(payload);
    this.applyIncomingJurisdictions(from, decoded.jurisdictions);
    // A Runtime announces only its own Entities' routes (Rust RUNTIME_BINDING).
    // Anyone can self-sign a lazy Entity profile; unbound, it could claim a
    // victim Runtime's id with another key or endpoint.
    const claimedRuntimeId = (profile: unknown): string => typeof profile === 'object' && profile !== null
      ? String((profile as { runtimeId?: unknown }).runtimeId ?? '')
      : '';
    const isOwn = (profile: unknown): boolean => normalizeRuntimeId(claimedRuntimeId(profile)) === normalizeRuntimeId(from);
    const own = decoded.profiles.filter(isOwn);
    if (own.length < decoded.profiles.length) {
      this.env.warn('network', 'P2P_GOSSIP_PROFILE_RUNTIME_BINDING', {
        from: String(from),
        count: decoded.profiles.length - own.length,
        firstRuntimeId: claimedRuntimeId(decoded.profiles.find(profile => !isOwn(profile))).slice(0, 42),
      });
    }
    await this.applyIncomingProfiles(from, own);
  }

  private async ensureProfilesUncoalesced(
    requestedEntityIds: string[],
    depth: number = 1,
    missIsRetried = false,
  ): Promise<boolean> {
    const startedAt = Date.now();
    let requiredEntityIds = this.expandRequiredProfileIds(requestedEntityIds);
    let missingEntityIds = requiredEntityIds.filter(entityId => !this.hasProfileForEntity(entityId));

    if (missingEntityIds.length > 0) {
      await this.fetchProfilesWithRetry(missingEntityIds, depth, missIsRetried);
    }

    requiredEntityIds = this.expandRequiredProfileIds(requestedEntityIds);
    missingEntityIds = requiredEntityIds.filter(entityId => !this.hasProfileForEntity(entityId));
    if (missingEntityIds.length > 0) {
      await this.fetchProfilesWithRetry(missingEntityIds, 1, missIsRetried);
    }

    const hubCountBeforeFullFetch = this.env.gossip?.getHubs?.().length || 0;
    // Route-finding needs the structural hub graph, not just the target profile.
    // But once the target is resolved and we already have hubs in cache, avoid
    // forcing an extra full-batch fetch on every sender-side payment attempt.
    if (missingEntityIds.length > 0 || hubCountBeforeFullFetch === 0) {
      await this.fetchProfilesWithRetry([], 1, missIsRetried);
    }

    requiredEntityIds = this.expandRequiredProfileIds(requestedEntityIds);
    missingEntityIds = requiredEntityIds.filter(entityId => !this.hasProfileForEntity(entityId));
    if (missingEntityIds.length === 0) return true;
    // Reported once and only here: a pass that a busy relay answers late is followed by another pass.
    if (!this.closing && !this.closed && this.getActiveClient()) {
      this.reportProfileMiss(missingEntityIds, Date.now() - startedAt, missIsRetried);
    }
    return false;
  }

  private getProfileByEntity(entityId: string): Profile | null {
    const targetEntityId = normalizeId(entityId);
    return this.env.gossip?.getProfile?.(targetEntityId) ?? null;
  }

  private expandRequiredProfileIds(entityIds: string[]): string[] {
    const required = new Set<string>(entityIds.map(normalizeId).filter(Boolean));
    for (const entityId of Array.from(required)) {
      const profile = this.getProfileByEntity(entityId);
      if (!profile) continue;
      for (const peerId of profile.publicAccounts) {
        const normalizedPeerId = normalizeId(peerId);
        if (normalizedPeerId) required.add(normalizedPeerId);
      }
    }
    return Array.from(required);
  }

  // Check if we have a profile for an entity in local gossip cache
  private hasProfileForEntity(entityId: string): boolean {
    return this.getProfileByEntity(entityId) !== null;
  }

  private waitForActiveDelay(delayMs: number): Promise<boolean> {
    const signal = this.shutdownController.signal;
    if (signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const finish = (active: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(active);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(true), delayMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // Fetch profiles from relay with bounded retry for cold or stale caches.
  /**
   * Masked directory page: profiles whose entityId starts with `prefix`
   * (≥4 hex chars after 0x), ordered by id, `limit` per page, continuing after
   * the exclusive `after` id. The relay does not learn which entry is wanted.
   * Resolves the page as applied to the local cache (verified profiles only).
   */
  private async fetchProfilesWithRetry(
    missingEntityIds: string[] = [],
    depth: number = 1,
    missIsRetried = false,
  ): Promise<boolean> {
    if (this.closing || this.closed) return false;
    if (!this.getActiveClient()) {
      // Before the relay session opens, a retried request simply asks again.
      if (missIsRetried) p2pLog.debug('profile.fetch_no_client_retried', { missingEntityIds });
      else this.env.warn('network', 'GOSSIP_PROFILE_FETCH_NO_CLIENT', { missingEntityIds });
      return false;
    }
    const startCount = this.env.gossip?.getProfiles?.()?.length || 0;
    for (const waitMs of GOSSIP_FETCH_RETRY_DELAYS_MS) {
      const client = this.getActiveClient();
      if (!client) return false;
      if (missingEntityIds.length > 0) {
        const stillMissing = missingEntityIds.filter(entityId => !this.hasProfileForEntity(entityId));
        if (stillMissing.length === 0) return true;
        this.requestProfileIds(client, stillMissing, depth);
      } else {
        this.requestSeedGossip('full');
      }
      if (!(await this.waitForActiveDelay(waitMs))) return false;
      const profiles = this.env.gossip?.getProfiles?.() || [];
      const hasAllMissing =
        missingEntityIds.length > 0 && missingEntityIds.every(entityId => this.hasProfileForEntity(entityId));
      if (missingEntityIds.length > 0) {
        if (hasAllMissing) return true;
      } else if (profiles.length > startCount) {
        return true;
      }
    }
    return false;
  }

  private reportProfileMiss(missingEntityIds: string[], elapsedMs: number, missIsRetried: boolean): void {
    if (missIsRetried) {
      // The requester asks again (a retryable read, a readiness poll): a miss
      // while the peer is still publishing is expected, not an incident.
      p2pLog.debug('profile.miss_retried', { missingEntityIds, elapsedMs });
      return;
    }
    this.env.warn('network', 'GOSSIP_PROFILE_MISS', { missingEntityIds, elapsedMs });
    this.sendDebugEvent({ level: 'warn', code: 'GOSSIP_PROFILE_MISS', missingEntityIds, elapsedMs });
  }

  async announceLocalProfiles(newSession = false) {
    if (this.closing || this.closed || this.backgroundIoPaused) return;
    const profiles = await this.getLocalProfilesForEntities(undefined, newSession);
    if (this.closing || this.closed) return;
    const jurisdictions = this.env.gossip.getJurisdictions();
    if (profiles.length === 0 && jurisdictions.length === 0) return;
    for (const profile of profiles) {
      this.env.gossip?.announce?.(profile);
      this.rememberAnnouncedProfile(profile);
    }
    this.publishProfilesToOpenDirectClients(profiles);

    // ALWAYS announce to relay for storage (relay stores regardless of 'to' field)
    const client = this.getActiveClient();
    if (client) {
      client.sendGossipAnnounce(this.runtimeId, {
        profiles,
        jurisdictions,
      } satisfies GossipResponsePayload);
    }

    // Also send to specific seeds if configured (for direct peer notification)
    for (const seedId of this.seedRuntimeIds) {
      this.announceProfilesTo(seedId, profiles);
    }
  }

  /**
   * A direct peer is an independent authenticated transport, not a relay
   * route.  Its first profile snapshot must therefore be written to that
   * exact socket after hello authentication.  Sending through
   * `announceProfilesTo` here would silently do nothing in direct-only
   * deployments because that method intentionally owns relay gossip.
   */
  private async announceLocalProfilesToDirectRuntime(
    targetRuntimeId: string,
    client: RuntimeWsClient,
  ): Promise<void> {
    if (this.closing || this.closed || this.backgroundIoPaused) return;
    const profiles = await this.getLocalProfilesForEntities(undefined, true);
    if (
      this.closing || this.closed || this.backgroundIoPaused ||
      this.directClients.get(targetRuntimeId) !== client ||
      !client.isOpen()
    ) return;
    if (profiles.length === 0) return;
    for (const profile of profiles) {
      this.env.gossip?.announce?.(profile);
      this.rememberAnnouncedProfile(profile);
    }
    this.publishDirectProfiles(targetRuntimeId, client, profiles);
  }

  private publishDirectProfiles(targetRuntimeId: string, client: RuntimeWsClient, profiles: Profile[]): void {
    if (profiles.length === 0) return;
    const published = this.directPublishedProfiles.get(client) ?? new Map<string, Profile>();
    const changed = profiles.filter(profile => published.get(normalizeId(profile.entityId)) !== profile);
    if (changed.length === 0) return;
    if (!client.sendGossipAnnounce(targetRuntimeId, { profiles: changed, jurisdictions: [] } satisfies GossipResponsePayload)) {
      throw retryFailure(
        'P2P_DIRECT_PROFILE_ANNOUNCE_NOT_SENT',
        `P2P_DIRECT_PROFILE_ANNOUNCE_NOT_SENT:${targetRuntimeId}`,
      );
    }
    for (const profile of changed) published.set(normalizeId(profile.entityId), profile);
    this.directPublishedProfiles.set(client, published);
  }

  private publishProfilesToOpenDirectClients(profiles: Profile[]): void {
    for (const [runtimeId, client] of Array.from(this.directClients.entries())) {
      if (!client.isOpen()) continue;
      try {
        this.publishDirectProfiles(runtimeId, client, profiles);
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        this.directClientErrors.set(runtimeId, { at: Date.now(), error: cause.message });
        reportDirectClientError(
          this.env,
          client.getUrl(),
          runtimeId,
          cause,
          () => this.loseDirectClient(runtimeId, client),
        );
      }
    }
  }

  private prepareDirectSourceProfiles(targetRuntimeId: string, client: RuntimeWsClient, envelope: RuntimeEntityInputsEnvelope): boolean {
    const sourceIds = directSourceIds(envelope.entityInputs);
    const missing = sourceIds.filter(entityId => !this.signedLocalProfiles.has(entityId));
    if (missing.length > 0) {
      for (const id of missing) this.waitingForSourceProfile.add(id);
      void this.announceProfilesForEntitiesNow(missing, 'direct-source-profile').catch(error => {
        this.env.warn('network', 'P2P_ANNOUNCE_FAILED', {
          reason: 'direct-source-profile',
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return false;
    }
    // The cached route has the current local board's certificate and Runtime
    // signature. Write it on this authenticated socket before the financial
    // envelope; a peer must not commit an Account whose ACK has no return route.
    // A fresh socket has no publication cache, including after process restart.
    const profiles = sourceIds.map(entityId => {
      const signed = this.signedLocalProfiles.get(entityId);
      if (!signed) throw new Error(`P2P_DIRECT_PROFILE_SIGNED_ROUTE_MISSING:${entityId}`);
      return signed.profile;
    });
    this.publishDirectProfiles(targetRuntimeId, client, profiles);
    return true;
  }

  /**
   * Sends these signed profiles again now, also to a peer that got them. A peer or relay refuses the profile of a new
   * registered Entity until it reads the registration from the chain, and it never says so.
   */
  async republishProfiles(targets: readonly { entityId: string; runtimeId: string }[]): Promise<void> {
    for (const { entityId, runtimeId } of targets) {
      const client = this.directClients.get(normalizeRuntimeId(runtimeId));
      if (client) this.directPublishedProfiles.get(client)?.delete(normalizeId(entityId));
      this.lastAnnouncedProfiles.delete(normalizeId(entityId));
    }
    try {
      await this.announceProfilesForEntitiesNow(targets.map(({ entityId }) => entityId), 'opening-resend', false);
    } catch (error) {
      this.env.warn('network', 'P2P_ANNOUNCE_FAILED', { reason: 'opening-resend', error: (error as Error).message });
    }
  }

  announceProfilesForEntities(entityIds: string[], reason: string = 'runtime-change') {
    if (this.closing || this.closed || this.backgroundIoPaused) return;
    if (!entityIds || entityIds.length === 0) return;
    for (const entityId of entityIds) {
      if (!entityId) continue;
      this.pendingAnnounceEntities.add(normalizeId(entityId));
    }
    if (this.announceTimer) return;
    this.announceTimer = setTimeout(() => {
      const startedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      const targets = Array.from(this.pendingAnnounceEntities);
      this.pendingAnnounceEntities.clear();
      this.announceTimer = null;
      if (this.closing || this.closed) return;
      this.announceProfilesNow(targets, reason).catch(error => {
        this.env.warn('network', 'P2P_ANNOUNCE_FAILED', { reason, error: (error as Error).message });
      });
      logSlowBrowserTimer('p2p.announce-debounce', startedAt, `targets=${targets.length} reason=${reason}`);
    }, PROFILE_ANNOUNCE_DEBOUNCE_MS);
  }

  async announceProfilesForEntitiesNow(
    entityIds: string[],
    reason: string = 'runtime-change',
    includePending = true,
  ): Promise<void> {
    if (this.closing || this.closed || this.backgroundIoPaused) return;
    if (!entityIds || entityIds.length === 0) return;
    const targets = new Set<string>();
    if (includePending) {
      for (const pending of this.pendingAnnounceEntities) {
        if (pending) targets.add(normalizeId(pending));
      }
    }
    for (const entityId of entityIds) {
      if (entityId) targets.add(normalizeId(entityId));
    }
    if (includePending) this.pendingAnnounceEntities.clear();
    if (includePending && this.announceTimer) {
      clearTimeout(this.announceTimer);
      this.announceTimer = null;
    }
    await this.announceProfilesNow(Array.from(targets), reason);
  }

  private rememberAnnouncedProfile(profile: Profile): void {
    this.lastAnnouncedProfiles.set(normalizeId(profile.entityId), {
      topologyKey: profileTopologyKey(profile),
      stateTopology: this.announceStateTopology(profile.entityId),
      at: Date.now(),
    });
  }

  /**
   * Compare values from the canonical descriptor before signing a route.
   * Its selected token rows and receive edges must refresh on first funding
   * or exhaustion even when credit policy and stored row counts are unchanged.
   */
  private announceStateTopology(entityId: string): AnnounceStateTopology | undefined {
    const replica = getEntityReplicaById(this.env, entityId);
    if (!replica) return undefined;
    const state = replica.state;
    const accounts: string[] = [];
    for (const [counterpartyId, account] of state.accounts) {
      // A newly authorized receive limit must reach senders immediately. With
      // a one-hour user heartbeat, suppressing this change leaves a solvent
      // recipient advertised at zero capacity after its first payment.
      const limits = account.publicPinned === true
        ? [...account.state.deltas].map(([id, delta]) => `${id}:${delta.leftCreditLimit}:${delta.rightCreditLimit}`).join(';')
        : '';
      accounts.push(`${counterpartyId}:${account.state.deltas.size}:${limits}`);
    }
    return {
      accountsKey: `${state.entityEncryptionPublicKey}|${accounts.sort(compareStableText).join(',')}`,
      // Every Entity commit clones its bounded shell. Object identity therefore
      // changed even after chat/payment-only frames and defeated the heartbeat.
      // Compare exact policy values; board, pricing and profile edits still publish.
      policyKey: safeStringify([state.profile, state.config, state.hubRebalanceConfig]),
      routingKey: safeStringify(profileAccountTopology(buildEntityProfileDescriptor(state))),
    };
  }

  private announceTopologyUnchanged(entityId: string): boolean {
    const previous = this.lastAnnouncedProfiles.get(normalizeId(entityId))?.stateTopology;
    if (!previous) return false;
    const current = this.announceStateTopology(entityId);
    if (!current) return false;
    return previous.accountsKey === current.accountsKey
      && previous.policyKey === current.policyKey
      && previous.routingKey === current.routingKey
      && Date.now() - (this.lastAnnouncedProfiles.get(normalizeId(entityId))?.at ?? 0) < this.profileHeartbeatMs;
  }

  /**
   * Capacity changes on every financial frame and are stale immediately under
   * load. Relay publication is therefore topology-triggered for every Entity,
   * including hubs; credit-policy changes publish immediately, while ordinary
   * balance hints refresh on the heartbeat. Bilateral admission remains final.
   */
  private shouldAnnounceProfile(profile: Profile): boolean {
    const previous = this.lastAnnouncedProfiles.get(normalizeId(profile.entityId));
    if (!previous) return true;
    if (!this.announceTopologyUnchanged(profile.entityId)) return true;
    if (previous.topologyKey !== profileTopologyKey(profile)) return true;
    return Date.now() - previous.at >= this.profileHeartbeatMs;
  }

  private async announceProfilesNow(entityIds: string[], reason: string) {
    if (this.closing || this.closed || this.backgroundIoPaused) return;
    const candidates = entityIds.filter(entityId => !this.announceTopologyUnchanged(entityId));
    if (candidates.length === 0) return;
    const builtProfiles = await this.getLocalProfilesForEntities(candidates);
    if (this.closing || this.closed) return;
    // The freshest certified profile always lands in the local cache (local
    // routing/UI see live capacities); only the network announce is gated.
    for (const profile of builtProfiles) this.env.gossip?.announce?.(profile);
    const profiles = builtProfiles.filter(profile => this.shouldAnnounceProfile(profile));
    if (profiles.length === 0) return;
    for (const profile of profiles) this.rememberAnnouncedProfile(profile);
    this.publishProfilesToOpenDirectClients(profiles);
    const client = this.getActiveClient();
    if (client) {
      client.sendGossipAnnounce(this.runtimeId, {
        profiles,
        jurisdictions: [],
      } satisfies GossipResponsePayload);
    }
    for (const seedId of this.seedRuntimeIds) {
      this.announceProfilesTo(seedId, profiles);
    }
    p2pLog.debug('profile.announce', {
      reason,
      count: profiles.length,
      entities: profiles.map(profile => shortId(profile.entityId)),
    });
  }

  /**
   * While this wallet had no session, the same words may have been open on another device. Peers keep the
   * newest route, so `newSession` signs one now: the last route of this device would lose to that copy, and
   * nobody could pay the Accounts that only this device has.
   */
  async getLocalProfilesForEntities(entityIds?: string[], newSession = false): Promise<Profile[]> {
    if (!this.env.state.eReplicas || this.env.state.eReplicas.size === 0) return [];
    const targetSet = entityIds && entityIds.length > 0 ? new Set(entityIds.map(normalizeId)) : null;
    const advertisedSet =
      this.advertiseEntityIds && this.advertiseEntityIds.length > 0
        ? new Set(this.advertiseEntityIds.map(normalizeId))
        : null;
    const profiles: Profile[] = [];
    const seen = new Set<string>();
    for (const [replicaKey, replica] of this.env.state.eReplicas.entries()) {
      const entityId = extractEntityId(replicaKey);
      const replicaSignerId = getReplicaSignerId(replicaKey);
      // Only advertise entities we can actually sign for.
      // This excludes imported/foreign replicas in browser runtimes while still
      // allowing server runtimes (runtimeId may differ from signer addresses).
      if (!replicaSignerId) {
        continue;
      }
      if (!(await hasCurrentBoardProfileRouteAuthority(this.env, replica, replicaSignerId))) continue;
      const normalizedEntityId = normalizeId(entityId);
      if (seen.has(normalizedEntityId)) continue;
      if (advertisedSet && !advertisedSet.has(normalizedEntityId)) continue;
      if (targetSet && !targetSet.has(normalizedEntityId)) continue;
      seen.add(normalizedEntityId);

      // The time of the last frame says when the state changed, not when this device was the one to reach.
      const existingProfile = this.env.gossip?.getProfile?.(entityId);
      const lastTimestamp = existingProfile?.lastUpdated || 0;
      const monotonicTimestamp = Math.max(lastTimestamp + 1, Date.now());
      const profile = buildLocalEntityProfile(this.env, replica.state, monotonicTimestamp);
      profile.runtimeId = this.runtimeId;
      profile.wsUrl = profile.metadata.isHub === true ? this.wsUrl : null;
      profile.relays = this.advertisedRelayUrls;
      const profileHash = computeProfileHash(profile);
      const certification = replica.hankoWitness?.get(profileHash);
      if (!certification || certification.type !== 'profile') {
        p2pLog.debug('profile.certification_pending', {
          entity: shortId(entityId),
          hash: profileHash.slice(0, 18),
          signer: shortId(replicaSignerId),
        });
        continue;
      }
      profile.metadata.profileHanko = certification.hanko;
      const routeKey = safeStringify([
        profileHash,
        certification.hanko,
        replicaSignerId,
        profile.runtimeId,
        profile.runtimeEncPubKey,
        profile.wsUrl,
        profile.relays,
        profile.metadata.mirrors ?? [],
      ]);
      const cached = this.signedLocalProfiles.get(normalizedEntityId);
      if (!newSession && cached && cached.key === routeKey && cached.profile.lastUpdated <= monotonicTimestamp) {
        profiles.push(cached.profile);
        continue;
      }
      const inflight = !newSession ? this.signingLocalProfiles.get(normalizedEntityId) : undefined;
      if (inflight && inflight.key === routeKey) {
        profiles.push(await inflight.promise);
        continue;
      }
      const signPromise = signProfileRuntimeRoute(this.env as RuntimeReplica, profile, replicaSignerId).then(
        signedProfile => {
          const current = this.signedLocalProfiles.get(normalizedEntityId);
          if (!current || signedProfile.lastUpdated >= current.profile.lastUpdated) {
            this.signedLocalProfiles.set(normalizedEntityId, { key: routeKey, profile: signedProfile });
          }
          if (this.waitingForSourceProfile.delete(normalizedEntityId)) requestRuntimeLoopWake(this.env);
          return signedProfile;
        },
      );
      this.signingLocalProfiles.set(normalizedEntityId, { key: routeKey, promise: signPromise });
      try {
        profiles.push(await signPromise);
      } finally {
        if (this.signingLocalProfiles.get(normalizedEntityId)?.promise === signPromise) {
          this.signingLocalProfiles.delete(normalizedEntityId);
        }
      }
    }
    return profiles;
  }

  private handleGossipRequest(from: string, payload: unknown) {
    if (!this.env.gossip?.getProfiles) return;
    try {
      const request = decodeGossipProfileBatchRequest(payload);
      const profiles = this.getLocalProfileBatch(request);

      const client = this.getActiveClient();
      if (!client) return;
      const jurisdictions = request.includeJurisdictions
        ? this.env.gossip.getJurisdictions()
        : [];
      client.sendGossipResponse(from, { profiles, jurisdictions } satisfies GossipResponsePayload);
    } catch (error) {
      this.env.warn('network', 'P2P_GOSSIP_REQUEST_REJECTED', {
        from,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private getLocalProfileBatch(request: GossipProfileBatchRequest = {}): Profile[] {
    const allProfiles = this.env.gossip?.getProfiles?.() || [];
    return selectProfileBatch(allProfiles, request, DEFAULT_GOSSIP_BATCH_LIMIT);
  }

  private async handleGossipResponse(from: string, payload: unknown, client?: RuntimeWsClient, inReplyTo?: string) {
    const pending = inReplyTo ? this.profilePageRequests.get(inReplyTo) : undefined;
    const page = pending?.client === client ? pending : undefined;
    try {
      const decoded = decodeGossipPayload(payload);
      this.applyIncomingJurisdictions(from, decoded.jurisdictions);
      await this.applyIncomingProfiles(from, decoded.profiles);
      page?.resolve(true);
      if (decoded.cursor === undefined || !client || this.closing || this.closed) return;
      // A relay restart or full refresh may rewind the session cursor.
      const directoryChanged = decoded.cursor !== (client.gossipCursor ?? 0);
      client.gossipCursor = decoded.cursor;
      if (decoded.hasMore === true) this.requestSeedGossip('incremental');
      else if (directoryChanged) {
        // A hubs-only page carries the whole directory cursor but omits ordinary peers.
        this.requestProfileIds(client, this.missingCommittedPeerProfiles());
      }
    } catch (error) {
      page?.resolve(false);
      this.env.warn('network', 'P2P_APPLY_PROFILES_ERROR', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private handleGossipAnnounce(from: string, payload: unknown) {
    this.admitGossipAnnouncement(from, payload).catch(err => {
      this.env.warn('network', 'P2P_APPLY_PROFILES_ERROR', { error: err.message });
    });
  }

  private applyIncomingJurisdictions(from: string, values: readonly unknown[]): void {
    const accepted: JurisdictionGossipAnnouncement[] = [];
    for (const value of values) {
      try {
        const announcement = decodeJurisdictionGossipAnnouncement(value, this.officialFoundationSignerId);
        if (this.env.gossip.announceJurisdiction(announcement, this.officialFoundationSignerId)) {
          accepted.push(announcement);
        }
      } catch (error) {
        p2pLog.warn('jurisdiction.dropped_invalid', {
          from: shortId(from),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (accepted.length > 0) this.onGossipJurisdictions(from, accepted);
  }

  private async applyIncomingProfiles(from: string, profiles: readonly unknown[]) {
    if (this.closing || this.closed) return;
    if (profiles.length === 0) return;
    const acceptedProfiles: Profile[] = [];
    // One line for each kind of refusal in a gossip frame: a peer chooses how many rows a frame has.
    const refusals = new Map<string, { count: number; first: Record<string, unknown> }>();
    const countAgain = (code: string): boolean => {
      const known = refusals.get(code);
      if (known) known.count += 1;
      return known !== undefined;
    };
    const refuse = (code: string, first: Record<string, unknown>): void => {
      if (!countAgain(code)) refusals.set(code, { count: 1, first });
    };
    try {
      for (const profile of profiles) {
        const { profile: sanitized, error: malformedReason } = sanitizeIncomingProfile(profile);
        if (!sanitized) {
          const entityId =
            typeof profile === 'object' && profile !== null && 'entityId' in profile
              ? String((profile as { entityId?: unknown }).entityId || 'unknown')
              : 'unknown';
          refuse('profile.dropped_malformed', {
            entity: shortId(entityId),
            reason: (malformedReason || 'unknown').slice(0, 200),
          });
          continue;
        }
        const verifiedRoute = this.getVerifiedRuntimeRoute(sanitized.entityId);
        if (verifiedRoute && verifiedRoute.lastUpdated >= sanitized.lastUpdated) {
          if (
            verifiedRoute.lastUpdated === sanitized.lastUpdated &&
            normalizeRuntimeId(verifiedRoute.runtimeId) !== normalizeRuntimeId(sanitized.runtimeId)
          ) {
            refuse('profile.dropped_equal_version_route_conflict', {
              entity: shortId(sanitized.entityId),
              acceptedRuntime: shortId(verifiedRoute.runtimeId),
              rejectedRuntime: shortId(sanitized.runtimeId),
              lastUpdated: sanitized.lastUpdated,
            });
          }
          continue;
        }
        if (this.isSelfRuntimeSpoof(sanitized)) {
          refuse('profile.self_runtime_spoof', {
            entity: shortId(sanitized.entityId),
            runtimeId: shortId(normalizeRuntimeId(sanitized.runtimeId)),
          });
          continue;
        }
        if (!sanitized.metadata.profileHanko) {
          refuse('profile.dropped_unsigned', { entity: shortId(sanitized.entityId) });
          continue;
        }
        // Cheap read-only capacity check BEFORE expensive signature verification.
        if (this.env.gossip?.canMakeRoom?.(sanitized) === false) {
          refuse('profile.dropped_no_room', {
            entity: shortId(sanitized.entityId),
            runtimeId: shortId(sanitized.runtimeId),
          });
          continue;
        }
        const result = await verifyProfileSignature(sanitized, this.env);
        if (this.closing || this.closed) return;
        if (!result.valid) {
          if (!countAgain('profile.invalid_signature')) {
            refuse('profile.invalid_signature', await describeInvalidProfileSignature(sanitized, result));
          }
          continue;
        }
        if (this.closing || this.closed) return;
        if (this.env.gossip?.makeRoom?.(sanitized) === false) {
          refuse('profile.dropped_no_room', {
            entity: shortId(sanitized.entityId),
            runtimeId: shortId(sanitized.runtimeId),
          });
          continue;
        }
        if (result.signerId && !this.rememberVerifiedProfileRoute(sanitized, result.signerId)) {
          continue;
        }
        this.env.gossip?.announce?.(sanitized);
        acceptedProfiles.push(sanitized);
      }
    } finally {
      for (const [code, { count, first }] of refusals) {
        p2pLog[code === 'profile.invalid_signature' ? 'error' : 'warn'](code, { from: shortId(from), count, ...first });
      }
    }
    if (this.closing || this.closed) return;
    this.onGossipProfiles(from, acceptedProfiles);
  }

  private closeClients() {
    const active = this.clients;
    this.clients = [];
    active.forEach((client, index) => this.retireClient(client, 'relay', String(index)));
  }

  private closeDirectClients() {
    for (const [runtimeId, client] of this.directClients.entries()) {
      this.retireClient(client, 'direct', runtimeId);
    }
    this.directPublishedProfiles.clear();
    this.signingLocalProfiles.clear();
    this.directClients.clear();
    this.directClientUrls.clear();
    this.directClientErrors.clear();
  }

  private retireClient(
    client: RuntimeWsClient,
    kind: 'relay' | 'direct',
    key: string,
  ): void {
    if (kind === 'relay') {
      for (const request of this.profilePageRequests.values()) {
        if (request.client === client) request.resolve(false);
      }
    }
    for (const retired of Array.from(this.retiringClients.keys())) {
      const candidate = retired as RuntimeWsClient & { isTransportClosed?: () => boolean };
      if (candidate.isTransportClosed?.() === true) this.retiringClients.delete(retired);
    }
    if (this.retiringClients.has(client)) return;
    this.retiringClients.set(client, { kind, key });
    client.close();
  }

  private retireRelayClient(client: RuntimeWsClient): void {
    this.clients = this.clients.filter(candidate => candidate !== client);
    this.retireClient(client, 'relay', client.getUrl());
  }

  private retireDirectClient(runtimeId: string, client: RuntimeWsClient): void {
    this.retireClient(client, 'direct', runtimeId);
    this.directPublishedProfiles.delete(client);
    if (this.directClients.get(runtimeId) === client) this.directClients.delete(runtimeId);
    this.directClientUrls.delete(runtimeId);
    this.directClientErrors.delete(runtimeId);
  }

  private loseDirectClient(runtimeId: string, client: RuntimeWsClient): void {
    if (this.directClients.get(runtimeId) !== client) return;
    this.retireDirectClient(runtimeId, client);
    this.scheduleDirectRedial(runtimeId);
  }

  private scheduleDirectRedial(runtimeId: string): void {
    this.scheduleRedial(directRedialKey(runtimeId), () => this.ensureDirectClientForRuntime(runtimeId));
  }

  private async drainAllClients(timeoutMs: number): Promise<void> {
    this.closeClients();
    this.closeDirectClients();
    const entries = [...this.retiringClients.entries()].map(([client, identity]) => ({
      ...identity,
      client,
    }));
    const results = await Promise.allSettled(entries.map(({ client }) => client.closeAndWait(timeoutMs)));
    const errors: Error[] = [];
    results.forEach((result, index) => {
      const entry = entries[index];
      if (!entry) return;
      if (result.status === 'rejected') {
        const cause = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
        errors.push(
          new Error(`P2P_${entry.kind.toUpperCase()}_CLOSE_FAILED:${entry.key || index}:${cause.message}`, { cause }),
        );
        return;
      }
      this.retiringClients.delete(entry.client);
    });
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'P2P_CLOSE_FAILED');
  }

  private getDirectPeerEndpoint(runtimeId: string): string | null {
    const normalizedTargetRuntimeId = normalizeRuntimeId(runtimeId);
    if (!normalizedTargetRuntimeId || normalizedTargetRuntimeId === this.runtimeId) return null;
    const profile = this.env.gossip?.getProfileByRuntimeId?.(normalizedTargetRuntimeId);
    if (profile?.metadata?.isHub !== true) return null;
    const endpoint = normalizeOptionalWsUrl(profile.wsUrl);
    return endpoint && isBrowserDirectWsEndpointAllowed(endpoint) ? endpoint : null;
  }

  private resolveTargetEncryptionKey(targetRuntimeId: string): Uint8Array | null {
    const normalizedTargetRuntimeId = normalizeRuntimeId(targetRuntimeId);
    if (!normalizedTargetRuntimeId) return null;
    // Anyone can self-sign a lazy Entity claiming another Runtime's runtimeId,
    // so prefer a route attested by targetRuntimeId itself (or a test fixture
    // without runtimeSignerId) over delegated/migrated routes on other signers.
    let selfAttested: { key: string; lastUpdated: number } | null = null;
    let delegated: { key: string; lastUpdated: number } | null = null;
    for (const route of this.verifiedProfileRoutes.values()) {
      if (normalizeRuntimeId(route.runtimeId) !== normalizedTargetRuntimeId) continue;
      const rawKey = route.runtimeEncPubKey;
      if (typeof rawKey !== 'string' || rawKey.length === 0) continue;
      const normalizedKey = rawKey.startsWith('0x') ? rawKey.toLowerCase() : `0x${rawKey.toLowerCase()}`;
      if (!/^0x[0-9a-f]{64}$/.test(normalizedKey)) continue;
      const isSelfAttested =
        !route.runtimeSignerId || normalizeRuntimeId(route.runtimeSignerId) === normalizedTargetRuntimeId;
      if (isSelfAttested) {
        if (!selfAttested || route.lastUpdated > selfAttested.lastUpdated) {
          selfAttested = { key: normalizedKey, lastUpdated: route.lastUpdated };
        }
      } else if (!delegated || route.lastUpdated > delegated.lastUpdated) {
        delegated = { key: normalizedKey, lastUpdated: route.lastUpdated };
      }
    }
    const chosen = selfAttested ?? delegated;
    return chosen ? hexToPubKey(chosen.key) : null;
  }

  private validateTransportEncryptionHint(fromRuntimeId: string, pubKeyHex: string): void {
    if (this.closing || this.closed) return;
    const normalizedRuntimeId = normalizeRuntimeId(fromRuntimeId);
    if (!normalizedRuntimeId) return;
    const signedKey = this.resolveTargetEncryptionKey(normalizedRuntimeId);
    // Relay identities need not publish Entity profiles. Their transport hint
    // is informational and never becomes encryption authority.
    if (!signedKey) return;
    let hintedKey: Uint8Array;
    try {
      hintedKey = hexToPubKey(pubKeyHex);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`P2P_TRANSPORT_ENCRYPTION_KEY_INVALID:${normalizedRuntimeId}:${detail}`);
    }
    if (signedKey.every((byte, index) => byte === hintedKey[index])) return;
    throw new Error(`P2P_TRANSPORT_ENCRYPTION_KEY_MISMATCH: runtimeId=${normalizedRuntimeId}`);
  }

  private handlePeerEncryptionKey(fromRuntimeId: string, pubKeyHex: string): void {
    try {
      this.validateTransportEncryptionHint(fromRuntimeId, pubKeyHex);
    } catch (error) {
      this.env.warn('network', 'P2P_TRANSPORT_ENCRYPTION_KEY_REJECTED', {
        runtimeId: normalizeRuntimeId(fromRuntimeId),
        error: (error as Error).message,
      });
      throw error;
    }
  }

  private ensureDirectClientForRuntime(runtimeId: string): void {
    if (this.closing || this.closed) return;
    const normalizedTargetRuntimeId = normalizeRuntimeId(runtimeId);
    if (!normalizedTargetRuntimeId || normalizedTargetRuntimeId === this.runtimeId) return;
    const existing = this.directClients.get(normalizedTargetRuntimeId);
    const existingUrl = this.directClientUrls.get(normalizedTargetRuntimeId);
    const endpoint = this.getDirectPeerEndpoint(normalizedTargetRuntimeId);
    if (!endpoint) {
      if (existing) this.retireDirectClient(normalizedTargetRuntimeId, existing);
      const redialKey = directRedialKey(normalizedTargetRuntimeId);
      const pendingRedial = this.redials.get(redialKey);
      if (pendingRedial?.timer) clearTimeout(pendingRedial.timer);
      this.redials.delete(redialKey);
      return;
    }
    if (existing && existingUrl === endpoint) {
      if (this.redials.get(directRedialKey(normalizedTargetRuntimeId))?.timer) return;
      // A never-authenticated socket may have lost the initial TCP backlog
      // race; retrying that admission cannot duplicate financial bytes.
      // Authenticated sockets remain terminal on unexpected close.
      existing.retryInitialConnect();
      return;
    }
    if (existing) {
      this.retireDirectClient(normalizedTargetRuntimeId, existing);
      const redialKey = directRedialKey(normalizedTargetRuntimeId);
      const pendingRedial = this.redials.get(redialKey);
      if (pendingRedial?.timer) clearTimeout(pendingRedial.timer);
      this.redials.delete(redialKey);
    } else if (this.redials.get(directRedialKey(normalizedTargetRuntimeId))?.timer) {
      return;
    } else if ([...this.retiringClients].some(
      ([client, { kind, key }]) => kind === 'direct' && key === normalizedTargetRuntimeId && !client.isTransportClosed(),
    )) {
      // The hub refuses a second session of this Runtime while the old socket is still open.
      this.scheduleDirectRedial(normalizedTargetRuntimeId);
      return;
    }
    const client = new RuntimeWsClient({
      url: endpoint,
      runtimeId: this.runtimeId,
      helloAudience: directRuntimeWsAudience(normalizedTargetRuntimeId),
      signerId: this.signerId,
      ...(this.env.runtimeSeed ? { seed: this.env.runtimeSeed } : {}),
      encryptionKeyPair: this.encryptionKeyPair,
      getTargetEncryptionKey: (targetRuntimeId: string) => {
        return this.resolveTargetEncryptionKey(targetRuntimeId);
      },
      onPeerEncryptionKey: (fromRuntimeId: string, pubKeyHex: string) => {
        this.handlePeerEncryptionKey(fromRuntimeId, pubKeyHex);
      },
      onOpen: () => {
        if (
          this.closing || this.closed ||
          this.directClients.get(normalizedTargetRuntimeId) !== client
        ) return;
        this.directClientErrors.delete(normalizedTargetRuntimeId);
        this.markSessionOpen(directRedialKey(normalizedTargetRuntimeId));
        void this.announceLocalProfilesToDirectRuntime(normalizedTargetRuntimeId, client).catch(error => {
          if (
            this.closing || this.closed ||
            this.directClients.get(normalizedTargetRuntimeId) !== client
          ) return;
          const cause = error instanceof Error ? error : new Error(String(error));
          this.directClientErrors.set(normalizedTargetRuntimeId, {
            at: Date.now(),
            error: cause.message,
          });
          reportDirectClientError(
            this.env,
            endpoint,
            normalizedTargetRuntimeId,
            cause,
            () => this.loseDirectClient(normalizedTargetRuntimeId, client),
          );
        });
      },
      onDeliveryReadyChange: ready => {
        if (this.directClients.get(normalizedTargetRuntimeId) !== client) return;
        for (const listener of this.readinessListeners) listener(normalizedTargetRuntimeId, ready);
      },
      signEnvelope: (to, envelope) => signRuntimeEntityInputsEnvelope(this.env, to, envelope),
      onEntityInputs: async (from, envelope, timestamp, sessionAuthenticated, wireBytes) => {
        if (this.directClients.get(normalizedTargetRuntimeId) !== client) {
          throw new Error(`P2P_DIRECT_CLIENT_OWNERSHIP_LOST:${normalizedTargetRuntimeId}`);
        }
        await this.acceptInboundEntityInputs('direct', from, envelope, timestamp, sessionAuthenticated === true, wireBytes);
      },
      onGossipAnnounce: async (from, payload) => {
        if (this.directClients.get(normalizedTargetRuntimeId) !== client) {
          throw new Error(`P2P_DIRECT_CLIENT_OWNERSHIP_LOST:${normalizedTargetRuntimeId}`);
        }
        await this.admitGossipAnnouncement(from, payload);
      },
      onError: error => {
        if (
          this.closing || this.closed ||
          this.directClients.get(normalizedTargetRuntimeId) !== client
        ) return;
        this.directClientErrors.set(normalizedTargetRuntimeId, {
          at: Date.now(),
          error: error.message,
        });
        reportDirectClientError(
          this.env,
          endpoint,
          normalizedTargetRuntimeId,
          error,
          () => this.loseDirectClient(normalizedTargetRuntimeId, client),
        );
      },
      onPeerSessionRejected: error => {
        if (
          this.closing || this.closed ||
          this.directClients.get(normalizedTargetRuntimeId) !== client
        ) return;
        // The client already closed the misbehaving socket. Retire it so a
        // fresh session replaces it; never a Runtime fault.
        this.env.error?.('network', 'WS_DIRECT_PEER_SESSION_REJECTED', {
          endpoint,
          targetRuntimeId: normalizedTargetRuntimeId,
          error: error.message,
        });
        this.loseDirectClient(normalizedTargetRuntimeId, client);
      },
      onInitialConnectClosed: () => {
        this.loseDirectClient(normalizedTargetRuntimeId, client);
      },
    });
    this.directClients.set(normalizedTargetRuntimeId, client);
    client.setReady(this.localReady);
    this.directClientUrls.set(normalizedTargetRuntimeId, endpoint);
    client.connect().catch(error => {
      if (this.closing || this.closed) return;
      reportDirectClientError(
        this.env,
        endpoint,
        normalizedTargetRuntimeId,
        error instanceof Error ? error : new Error(String(error)),
        () => this.loseDirectClient(normalizedTargetRuntimeId, client),
      );
    });
  }

}
