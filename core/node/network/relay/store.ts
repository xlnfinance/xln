/**
 * Relay Store — transport-agnostic state container for the WS relay.
 *
 * Holds clients, gossip profiles, encryption keys, pending messages,
 * and debug events. No WebSocket API, no crypto, no RuntimeReplica.
 */

import { LIMITS } from '../../../config/constants';
import { normalizeRuntimeId } from '../p2p/auth/runtime-id';
import { canonicalizeProfile, isHubProfile, type Profile } from '../../../entity/profile';
import { safeStringify } from '../../../protocol/serialization';
import { isRecord } from '../../../support/boundary-guards';
import { normalizeRuntimeFailureCode } from '../../../protocol/errors/failure-taxonomy';
import { isDeliveryDelivered, type DeliveryResult } from '../../../protocol/payments/delivery-result';
import {
  DEFAULT_GOSSIP_BATCH_LIMIT,
  selectFromDirectory,
  type GossipProfileBatchRequest,
} from '../p2p/gossip/profile-batch';
import { redactTelemetryValue } from '../../../support/telemetry-redaction';
import type { WebSocketSendResult } from '../websocket-send-result';
import type { RelayFlow, RelayPool } from './admission';
import {
  computeJurisdictionGossipHash,
  decodeJurisdictionGossipAnnouncement,
  jurisdictionGossipScopeIsFull,
  type JurisdictionGossipAnnouncement,
} from '../../../protocol/gossip-announcement';
import {
  MAX_CLIENT_REPORTS,
  type ClientReportJournal,
  type ClientReportRecord,
} from './client-reports';
import type { RelayIncidentJournal } from './incident-journal';
import { routeGraph, type RouteGraphs } from './reads/route-graphs';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RelayClient = {
  ws: RelaySocketLike;
  runtimeId: string;
  lastSeen: number;
  /** Reverse index of this session's outgoing peer_ready requests. */
  waitingFor?: Set<string>;
};

export type RelaySocketLike = RelayFlow & {
  send(data: string | Uint8Array): WebSocketSendResult;
  ping?(): unknown;
  terminate?(): unknown;
  readyState?: unknown;
};

export type RelayDebugEvent = {
  id: number;
  ts: number;
  event: string;
  rootFingerprint?: string | undefined;
  runtimeId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  msgType?: string | undefined;
  status?: string | undefined;
  reason?: string | undefined;
  encrypted?: boolean | undefined;
  size?: number | undefined;
  queueSize?: number | undefined;
  delivery?: DeliveryResult | undefined;
  details?: unknown;
};

const RELAY_DEBUG_INCIDENT_STATES = ['unread', 'acknowledged', 'resolved'] as const;
export type RelayDebugIncidentState = (typeof RELAY_DEBUG_INCIDENT_STATES)[number];
export const isRelayDebugIncidentState = (value: unknown): value is RelayDebugIncidentState =>
  RELAY_DEBUG_INCIDENT_STATES.some(state => state === value);

export type RelayDebugIncident = {
  fingerprint: string;
  state: RelayDebugIncidentState;
  source: string;
  code: string;
  message: string;
  runtimeId?: string | undefined;
  firstSeen: number;
  lastSeen: number;
  count: number;
  firstEventId: number;
  lastEventId: number;
  sample: RelayDebugEvent;
};

export type RelayStore = {
  admission?: RelayPool;
  serverId: string;
  clients: Map<string, RelayClient>;
  missedRelayTargets: Map<string, Set<string>>;
  maxGossipProfiles: number;
  maxGossipProfilesPerRuntime: number;
  /** In the order of `seq`: a stored update moves to the end, so a page is read without a copy or a sort. */
  gossipProfiles: Map<string, { profile: Profile; timestamp: number; seq: number }>;
  /** Monotonic receipt sequence; every stored profile update takes the next value. */
  gossipSeq: number;
  routeGraphs: RouteGraphs;
  gossipJurisdictions: Map<string, JurisdictionGossipAnnouncement>;
  officialFoundationSignerId?: string | undefined;
  debugEvents: RelayDebugEvent[];
  debugEventByteLengths: number[];
  debugEventBytes: number;
  debugIncidents: Map<string, RelayDebugIncident>;
  debugId: number;
  incidentJournal?: RelayIncidentJournal | undefined;
  clientReports: ClientReportRecord[];
  clientReportSeq: number;
  clientReportJournal?: ClientReportJournal | undefined;
  activeHubEntityIds: string[];
};

const MAX_DEBUG_EVENTS = 5000;
export const MAX_DEBUG_EVENT_BYTES = 64 * 1024;
export const MAX_DEBUG_TIMELINE_BYTES = 8 * 1024 * 1024;
const MAX_DEBUG_INCIDENTS = 1000;

export type RelayStoreOptions = {
  maxGossipProfiles?: number;
  maxGossipProfilesPerRuntime?: number;
  incidentJournal?: RelayIncidentJournal;
  clientReportJournal?: ClientReportJournal;
  officialFoundationSignerId?: string;
};

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export const createRelayStore = (serverId: string, options: RelayStoreOptions = {}): RelayStore => {
  const { incidentJournal, clientReportJournal } = options;
  const incidents = incidentJournal?.incidents ?? [];
  return {
    serverId,
    clients: new Map(),
    missedRelayTargets: new Map(),
    maxGossipProfiles: Math.max(1, Math.floor(Number(options.maxGossipProfiles ?? LIMITS.MAX_GOSSIP_PROFILES))),
    maxGossipProfilesPerRuntime: Math.max(
      1, Math.floor(Number(options.maxGossipProfilesPerRuntime ?? LIMITS.MAX_GOSSIP_PROFILES_PER_RUNTIME)),
    ),
    gossipProfiles: new Map(),
    gossipSeq: 0,
    routeGraphs: new Map(),
    gossipJurisdictions: new Map(),
    ...(options.officialFoundationSignerId
      ? { officialFoundationSignerId: options.officialFoundationSignerId }
      : {}),
    debugEvents: [],
    debugEventByteLengths: [],
    debugEventBytes: 0,
    debugIncidents: new Map(incidents.map(incident => [incident.fingerprint, incident])),
    debugId: Math.max(incidentJournal?.debugId ?? 0, ...incidents.map(incident => incident.lastEventId)),
    incidentJournal,
    clientReports: (clientReportJournal?.initialReports ?? []).slice(-MAX_CLIENT_REPORTS),
    clientReportSeq: clientReportJournal?.lastId ?? 0,
    clientReportJournal,
    activeHubEntityIds: [],
  };
};

export const pushClientReport = (
  store: RelayStore,
  input: Omit<ClientReportRecord, 'id' | 'ts'> & { ts?: number },
): ClientReportRecord => {
  store.clientReportSeq += 1;
  const record: ClientReportRecord = {
    ...input,
    id: store.clientReportSeq,
    ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? Math.floor(input.ts) : Date.now(),
  };
  store.clientReports.push(record);
  if (store.clientReports.length > MAX_CLIENT_REPORTS) {
    store.clientReports.splice(0, store.clientReports.length - MAX_CLIENT_REPORTS);
  }
  store.clientReportJournal?.record(record);
  return record;
};

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

const isRelaySocketOpen = (ws: unknown): boolean => {
  if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return false;
  const readyState = Number((ws as { readyState?: unknown }).readyState);
  return !Number.isFinite(readyState) || readyState === 1;
};

// ---------------------------------------------------------------------------
// Debug events
// ---------------------------------------------------------------------------

const asRecord = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

const boundedText = (value: unknown, maxLength = 1000): string =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

const incidentHash = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

const normalizeRootFingerprint = (value: unknown): string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{7,199}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : '';

const classifyDebugIncident = (
  event: RelayDebugEvent,
): Pick<RelayDebugIncident, 'fingerprint' | 'source' | 'code' | 'message' | 'runtimeId'> | null => {
  const details = asRecord(event.details);
  const payload = asRecord(details?.['payload']);
  const payloadData = asRecord(payload?.['data']);
  const severity = boundedText(
    details?.['severity'] ?? details?.['level'] ?? payload?.['level'],
    20,
  ).toLowerCase();
  const isError =
    event.event === 'error' ||
    event.event === 'browser_error' ||
    severity === 'error' ||
    severity === 'fatal' ||
    event.status === 'error' ||
    event.status === 'fatal' ||
    (event.status === 'failed' && event.delivery?.fatal !== false) ||
    event.delivery?.fatal === true;
  if (!isError) return null;

  const rawCode =
    boundedText(payloadData?.['message'], 200) ||
    boundedText(payload?.['message'], 200) ||
    boundedText(details?.['code'], 200) ||
    boundedText(event.reason, 200) ||
    boundedText(details?.['message'], 200) ||
    event.event;
  const code = normalizeRuntimeFailureCode(rawCode);
  const message =
    boundedText(payloadData?.['message'], 2000) ||
    boundedText(details?.['message'], 2000) ||
    boundedText(event.reason, 2000) ||
    boundedText(payload?.['message'], 2000) ||
    code;
  const source =
    boundedText(details?.['source'], 80) ||
    boundedText(payload?.['category'], 80) ||
    (event.event === 'browser_error' ? 'browser' : event.event);
  const runtimeId =
    boundedText(event.runtimeId, 200) ||
    boundedText(payload?.['runtimeId'], 200) ||
    boundedText(event.from, 200) ||
    undefined;
  const stackHead =
    boundedText(details?.['stack'], 4000).split('\n').slice(0, 2).join('\n') ||
    boundedText(payloadData?.['stack'], 4000).split('\n').slice(0, 2).join('\n');
  const genericCode = code === 'ERROR' || code === 'BROWSER_ERROR' || code.endsWith('_ERROR');
  const basis = [code, runtimeId ?? '', genericCode ? message : '', stackHead].join('|');
  return {
    fingerprint: normalizeRootFingerprint(event.rootFingerprint) || `${code.toLowerCase()}-${incidentHash(basis)}`,
    source,
    code,
    message,
    runtimeId,
  };
};

type RetainedIncident = Pick<RelayDebugIncident, 'state' | 'lastSeen'>;

/** Incidents to keep come first: open before resolved, then the most recent. */
export const compareIncidentRetention = (left: RetainedIncident, right: RetainedIncident): number =>
  Number(left.state === 'resolved') - Number(right.state === 'resolved') || right.lastSeen - left.lastSeen;

const trimDebugIncidents = (store: RelayStore): void => {
  if (store.debugIncidents.size <= MAX_DEBUG_INCIDENTS) return;
  const candidates = Array.from(store.debugIncidents.values())
    .sort((left, right) => compareIncidentRetention(right, left));
  for (const incident of candidates.slice(0, store.debugIncidents.size - MAX_DEBUG_INCIDENTS)) {
    store.debugIncidents.delete(incident.fingerprint);
  }
};

const updateDebugIncident = (store: RelayStore, event: RelayDebugEvent): RelayDebugIncident | null => {
  const classified = classifyDebugIncident(event);
  if (!classified) return null;
  const existing = store.debugIncidents.get(classified.fingerprint);
  store.debugIncidents.set(classified.fingerprint, existing
    ? {
        ...existing,
        state: 'unread',
        message: classified.message,
        runtimeId: classified.runtimeId,
        lastSeen: event.ts,
        count: existing.count + 1,
        lastEventId: event.id,
        sample: event,
      }
    : {
        ...classified,
        state: 'unread',
        firstSeen: event.ts,
        lastSeen: event.ts,
        count: 1,
        firstEventId: event.id,
        lastEventId: event.id,
        sample: event,
      });
  trimDebugIncidents(store);
  const persisted = store.debugIncidents.get(classified.fingerprint);
  if (persisted) store.incidentJournal?.record(persisted);
  return persisted ?? null;
};

const relayDeliveryWarnAt = new Map<string, number>();

const MAX_DEBUG_EVENT_TEXT_CHARS = 8_192;

// Peers size these fields (error text, rejected key names). Bound each string
// rather than throw: this runs in catch handlers, where a throw exited the
// process.
const boundDebugEventText = (value: unknown, depth: number): unknown => {
  if (typeof value === 'string') {
    return value.length > MAX_DEBUG_EVENT_TEXT_CHARS
      ? `${value.slice(0, MAX_DEBUG_EVENT_TEXT_CHARS)}...[+${value.length - MAX_DEBUG_EVENT_TEXT_CHARS} chars]`
      : value;
  }
  if (depth >= 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => boundDebugEventText(item, depth + 1));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key.length > MAX_DEBUG_EVENT_TEXT_CHARS ? key.slice(0, MAX_DEBUG_EVENT_TEXT_CHARS) : key,
    boundDebugEventText(item, depth + 1),
  ]));
};

const debugEventBytes = (event: RelayDebugEvent): number =>
  new TextEncoder().encode(safeStringify(event)).byteLength;

export const pushDebugEvent = (
  store: RelayStore,
  event: Omit<RelayDebugEvent, 'id' | 'ts'>,
  options: { persistIncident?: boolean } = {},
): RelayDebugIncident | null => {
  const nextDebugId = store.incidentJournal?.allocateDebugId() ?? store.debugId + 1;
  if (!Number.isSafeInteger(nextDebugId) || nextDebugId <= store.debugId) {
    throw new Error(`DEBUG_EVENT_ID_INVALID:current=${store.debugId}:next=${String(nextDebugId)}`);
  }
  const redactedEvent = redactTelemetryValue(event) as Omit<RelayDebugEvent, 'id' | 'ts'>;
  let storedEvent: RelayDebugEvent = {
    id: nextDebugId,
    ts: Date.now(),
    ...redactedEvent,
  };
  let eventBytes = debugEventBytes(storedEvent);
  if (eventBytes > MAX_DEBUG_EVENT_BYTES) {
    storedEvent = boundDebugEventText(storedEvent, 0) as RelayDebugEvent;
    eventBytes = debugEventBytes(storedEvent);
  }
  if (eventBytes > MAX_DEBUG_EVENT_BYTES) {
    storedEvent = { ...storedEvent, details: { droppedBytes: eventBytes } };
    eventBytes = debugEventBytes(storedEvent);
  }
  if (eventBytes > MAX_DEBUG_EVENT_BYTES) {
    throw new Error(`DEBUG_EVENT_TOO_LARGE:bytes=${eventBytes}:max=${MAX_DEBUG_EVENT_BYTES}`);
  }
  store.debugId = nextDebugId;
  // Drain investigations live on these events: a stuck bilateral ACK leaves
  // no other trace. Surface non-delivered outcomes at warn (rate-limited per
  // reason) so one HLT run's log answers "where did the ACK die".
  if (storedEvent.event === 'delivery' && storedEvent.delivery && !isDeliveryDelivered(storedEvent.delivery)) {
    const reason = String((storedEvent as { reason?: unknown }).reason ?? 'unknown');
    const now = Date.now();
    const lastAt = relayDeliveryWarnAt.get(reason) ?? 0;
    if (now - lastAt >= 10_000) {
      relayDeliveryWarnAt.set(reason, now);
      console.warn(
        `[RELAY-DELIVERY] non-delivered reason=${reason} from=${String(storedEvent.from ?? '').slice(-8)} to=${String(storedEvent.to ?? '').slice(-8)} msgType=${String((storedEvent as { msgType?: unknown }).msgType ?? '')}`,
      );
    }
  }
  store.debugEvents.push(storedEvent);
  store.debugEventByteLengths.push(eventBytes);
  store.debugEventBytes += eventBytes;
  const incident = options.persistIncident === false ? null : updateDebugIncident(store, storedEvent);
  while (
    store.debugEvents.length > MAX_DEBUG_EVENTS ||
    store.debugEventBytes > MAX_DEBUG_TIMELINE_BYTES
  ) {
    const removedEvent = store.debugEvents.shift();
    const removedBytes = store.debugEventByteLengths.shift();
    if (!removedEvent || removedBytes === undefined) {
      throw new Error('DEBUG_EVENT_TIMELINE_ACCOUNTING_DIVERGED');
    }
    store.debugEventBytes -= removedBytes;
  }
  if (
    store.debugEvents.length !== store.debugEventByteLengths.length ||
    store.debugEventBytes < 0
  ) {
    throw new Error('DEBUG_EVENT_TIMELINE_ACCOUNTING_INVALID');
  }
  return incident;
};

export const setDebugIncidentState = (
  store: RelayStore,
  fingerprint: string,
  state: RelayDebugIncidentState,
): RelayDebugIncident => {
  const incident = store.debugIncidents.get(fingerprint);
  if (!incident) throw new Error(`DEBUG_INCIDENT_NOT_FOUND:${fingerprint}`);
  const updated = { ...incident, state };
  store.debugIncidents.set(fingerprint, updated);
  store.incidentJournal?.record(updated);
  return updated;
};

/**
 * Clear the high-volume event timeline while retaining grouped incidents.
 *
 * Event ids are cursors, so they must remain monotonic for the lifetime of the
 * incident registry. Resetting debugId while incidents survive makes afterId
 * queries skip new events until the counter catches up to its old value.
 */
export const clearDebugTimeline = (store: RelayStore): void => {
  store.debugEvents.length = 0;
  store.debugEventByteLengths.length = 0;
  store.debugEventBytes = 0;
};

// ---------------------------------------------------------------------------
// Gossip profiles
// ---------------------------------------------------------------------------

/**
 * One Runtime cannot take the whole list, and a full list never keeps out a new wallet or hub:
 * first evict the oldest profile of a disconnected Runtime (wallets before hubs); if every stored
 * Runtime is connected, evict the oldest excess profile from a connected Runtime holding > 1
 * profile (wallets before hubs) so connected Sybil Runtimes can never lock out a newcomer's first route.
 */
const makeRoomForProfile = (store: RelayStore, runtimeId: string): string | null => {
  const counts = new Map<string, number>();
  for (const { profile } of store.gossipProfiles.values()) {
    counts.set(profile.runtimeId, (counts.get(profile.runtimeId) ?? 0) + 1);
  }
  const ofRuntime = counts.get(runtimeId) ?? 0;
  if (ofRuntime >= store.maxGossipProfilesPerRuntime) return 'GOSSIP_PROFILE_RUNTIME_LIMIT';
  if (store.gossipProfiles.size < store.maxGossipProfiles) return null;
  let oldestDisconnected: { entityId: string; hub: boolean; seq: number } | undefined;
  let oldestExcessConnected: { entityId: string; hub: boolean; seq: number } | undefined;
  for (const [entityId, { profile, seq }] of store.gossipProfiles) {
    const hub = isHubProfile(profile);
    if (!store.clients.has(profile.runtimeId)) {
      if (!oldestDisconnected || (hub === oldestDisconnected.hub ? seq < oldestDisconnected.seq : oldestDisconnected.hub)) {
        oldestDisconnected = { entityId, hub, seq };
      }
      continue;
    }
    if (ofRuntime === 0 && (counts.get(profile.runtimeId) ?? 0) > 1 && profile.runtimeId !== runtimeId) {
      if (!oldestExcessConnected || (hub === oldestExcessConnected.hub ? seq < oldestExcessConnected.seq : oldestExcessConnected.hub)) {
        oldestExcessConnected = { entityId, hub, seq };
      }
    }
  }
  const victim = oldestDisconnected ?? oldestExcessConnected;
  if (!victim) return 'GOSSIP_PROFILE_CAP_EXCEEDED';
  store.gossipProfiles.delete(victim.entityId);
  return null;
};

/**
 * Read-only admission precheck run BEFORE expensive profile signature verification.
 * Returns null if admissible, or a refusal code (never mutates/evicts).
 */
export const gossipProfilePrecheckRefusal = (store: RelayStore, profile: Profile): string | null => {
  const canonicalProfile = canonicalizeProfile(profile);
  const entityId = canonicalProfile.entityId;
  if (!entityId) return 'GOSSIP_PROFILE_ENTITY_ID_MISSING';
  const existing = store.gossipProfiles.get(entityId);
  if (existing && existing.timestamp >= canonicalProfile.lastUpdated) {
    return 'GOSSIP_PROFILE_STALE';
  }
  if (!existing) {
    let ofRuntime = 0;
    for (const { profile: stored } of store.gossipProfiles.values()) {
      if (stored.runtimeId === canonicalProfile.runtimeId) ofRuntime += 1;
      if (ofRuntime >= store.maxGossipProfilesPerRuntime) return 'GOSSIP_PROFILE_RUNTIME_LIMIT';
    }
  }
  return null;
};

export const storeVerifiedGossipProfile = (store: RelayStore, profile: Profile): boolean => {
  const canonicalProfile = canonicalizeProfile(profile);
  const entityId = canonicalProfile.entityId;
  if (!entityId) return false;
  const newTs = canonicalProfile.lastUpdated;
  const existing = store.gossipProfiles.get(entityId);
  if (existing && existing.timestamp >= newTs) return false;
  const refusal = existing ? null : makeRoomForProfile(store, canonicalProfile.runtimeId);
  if (refusal) {
    pushDebugEvent(store, {
      event: 'gossip_drop',
      status: 'dropped',
      reason: refusal,
      details: { entityId, runtimeId: canonicalProfile.runtimeId, maxGossipProfiles: store.maxGossipProfiles },
    });
    return false;
  }
  store.gossipSeq += 1;
  store.gossipProfiles.delete(entityId);
  store.gossipProfiles.set(entityId, { profile: canonicalProfile, timestamp: newTs, seq: store.gossipSeq });
  return true;
};

export const getAllGossipProfiles = (store: RelayStore): Profile[] =>
  Array.from(store.gossipProfiles.values(), entry => entry.profile);

export const storeVerifiedJurisdictionAnnouncement = (
  store: RelayStore,
  value: unknown,
): JurisdictionGossipAnnouncement | null => {
  const announcement = decodeJurisdictionGossipAnnouncement(value, store.officialFoundationSignerId);
  const id = computeJurisdictionGossipHash(announcement);
  if (store.gossipJurisdictions.has(id)) return null;
  if (jurisdictionGossipScopeIsFull(store.gossipJurisdictions.values(), announcement.scope)) {
    throw new Error('RELAY_JURISDICTION_GOSSIP_CAP_EXCEEDED');
  }
  store.gossipJurisdictions.set(id, announcement);
  return announcement;
};

export const getAllGossipJurisdictions = (
  store: RelayStore,
): JurisdictionGossipAnnouncement[] => Array.from(store.gossipJurisdictions.values());

export type GossipProfileBatchPage = Readonly<{
  profiles: Profile[];
  cursor?: number;
  hasMore?: boolean;
  /** Steps of the route search behind this page. */
  searchSteps?: number;
}>;

/**
 * Default/hub directory sync is an exact relay-sequence page. Explicit
 * ids/route/prefix lookups never move that cursor: otherwise one targeted
 * lookup could skip unrelated profiles that the Runtime has not received.
 */
export const getProfileBatchPage = (
  store: RelayStore,
  request: GossipProfileBatchRequest = {},
  now = Date.now(),
): GossipProfileBatchPage => {
  const explicitLookup = request.ids !== undefined || request.routeTo !== undefined || request.prefix !== undefined;
  if (explicitLookup) {
    let searchSteps: number | undefined;
    const profiles = selectFromDirectory({
      all: () => getAllGossipProfiles(store),
      get: entityId => store.gossipProfiles.get(entityId)?.profile,
      graph: routeTo => routeGraph(store, routeTo, now),
      searched: steps => { searchSteps = steps; },
    }, request, DEFAULT_GOSSIP_BATCH_LIMIT);
    return { profiles, ...(searchSteps === undefined ? {} : { searchSteps }) };
  }

  const sinceSeq = Math.min(request.sinceSeq ?? 0, store.gossipSeq);
  const limit = Math.min(
    DEFAULT_GOSSIP_BATCH_LIMIT,
    Math.max(1, Math.floor(request.limit ?? DEFAULT_GOSSIP_BATCH_LIMIT)),
  );
  const hubsOnly = request.set === 'hubs';
  const profiles: Profile[] = [];
  let cursor = sinceSeq;
  if (sinceSeq === store.gossipSeq) return { profiles, cursor, hasMore: false };
  for (const entry of store.gossipProfiles.values()) {
    if (entry.seq <= sinceSeq) continue;
    cursor = entry.seq;
    if (!hubsOnly || entry.profile.metadata.isHub === true) profiles.push(entry.profile);
    if (profiles.length >= limit) break;
  }
  if (cursor < store.gossipSeq && profiles.length < limit) cursor = store.gossipSeq;
  return { profiles, cursor, hasMore: cursor < store.gossipSeq };
};

// ---------------------------------------------------------------------------
// Client registry
// ---------------------------------------------------------------------------

export const unregisterClient = (store: RelayStore, key: string, ws: RelaySocketLike): boolean => {
  const client = store.clients.get(key);
  if (client?.ws !== ws) return false;
  for (const target of client.waitingFor ?? []) {
    const senders = store.missedRelayTargets.get(target);
    if (senders?.delete(key) && !senders.size) store.missedRelayTargets.delete(target);
  }
  store.clients.delete(key);
  return true;
};

export const registerClient = (store: RelayStore, runtimeId: string, ws: RelaySocketLike): boolean => {
  const key = normalizeRuntimeId(runtimeId);
  if (!key) return false;
  const existing = store.clients.get(key);
  if (existing?.ws === ws) return true;
  if (existing) {
    if (!isRelaySocketOpen(existing.ws)) {
      unregisterClient(store, key, existing.ws);
    } else {
      pushDebugEvent(store, {
        event: 'ws_duplicate_runtime_rejected',
        runtimeId: key,
        from: key,
        status: 'rejected',
        reason: 'DUPLICATE_RUNTIME_CONNECTION',
        details: {
          runtimeId: key,
        },
      });
      return false;
    }
  }
  store.clients.set(key, {
    ws,
    runtimeId: key,
    lastSeen: Date.now(),
  });
  return true;
};
