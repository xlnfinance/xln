import { safeStringify } from '../../protocol/serialization';
import { requireBoundaryInteger, requireBoundaryRecord } from '../../protocol/boundary-validation';
import { maybeHandleRelayDebugRequest } from '../network/relay/debug-http';
import type { RelayStore } from '../network/relay/store';
import { handleKnownProfileRequest } from '../api/server/network/gossip-profiles';
import { DebugEntityLimitError, getDebugEntityEntries, parseDebugEntityLimit } from './hub/public-discovery';
import { hasHealthyHubRuntime } from './health/health-model';
import type { HubChild, MarketMakerChild } from './orchestrator-types';
import {
  formatHubActivityCursor,
  HubActivityCursorError,
  mergeHubActivity,
  parseHubActivityCursor,
  type HubActivityCursor,
} from './debug-activity';
import { isChildAlive } from '../../support/process/child-alive';

type OrchestratorDebugApiDeps = {
  request: Request;
  pathname: string;
  url: URL;
  headers: HeadersInit;
  hubApiHost: string;
  relayStore: RelayStore;
  hubChildren: HubChild[];
  marketMakerChild: MarketMakerChild;
  operatorAuthorized: boolean;
  pollAllHubHealth: () => Promise<void>;
  pollMarketMakerHealth: () => Promise<void>;
};

const handleDebugEntities = async (deps: OrchestratorDebugApiDeps): Promise<Response> => {
  let limit: number;
  try {
    limit = parseDebugEntityLimit(deps.url.searchParams.get('limit'));
  } catch (error) {
    if (!(error instanceof DebugEntityLimitError)) throw error;
    return new Response(safeStringify({ error: error.message, code: error.code }), { status: 400, headers: deps.headers });
  }
  await deps.pollAllHubHealth();
  await deps.pollMarketMakerHealth();
  const entities = getDebugEntityEntries({
    requestUrl: deps.url,
    relayStore: deps.relayStore,
    hubChildren: deps.hubChildren,
    limit,
  }).map((entity) => {
    const hubChild = deps.hubChildren.find((child) => {
      const childEntityId = String(child.lastInfo?.entityId || child.lastHealth?.entityId || '').toLowerCase();
      return childEntityId === entity.entityId.toLowerCase();
    });
    return {
      ...entity,
      apiPort: hubChild?.apiPort ?? null,
      exitCode: hubChild?.exitCode ?? null,
      dbPath: hubChild?.dbPath ?? null,
    };
  });

  if (deps.marketMakerChild.lastInfo?.entityId || deps.marketMakerChild.lastHealth?.entityId) {
    const entityId = String(deps.marketMakerChild.lastInfo?.entityId || deps.marketMakerChild.lastHealth?.entityId || '').toLowerCase();
    const existing = entities.find(entry => String(entry.entityId || '').toLowerCase() === entityId);
    if (!existing) {
      entities.unshift({
        entityId,
        runtimeId: String(deps.marketMakerChild.lastInfo?.runtimeId || deps.marketMakerChild.lastHealth?.runtimeId || ''),
        name: deps.marketMakerChild.name,
        isHub: false,
        online: isChildAlive(deps.marketMakerChild.proc) && Boolean(deps.marketMakerChild.lastHealth),
        lastUpdated: Date.now(),
        accounts: [],
        publicAccounts: [],
        metadata: { isMarketMaker: true },
        apiPort: deps.marketMakerChild.apiPort,
        exitCode: deps.marketMakerChild.exitCode,
        dbPath: deps.marketMakerChild.dbPath,
      });
    }
  }

  return new Response(safeStringify({ entities }), { headers: deps.headers });
};

const handleGossipProfile = (deps: OrchestratorDebugApiDeps): Response => {
  return handleKnownProfileRequest({
    request: deps.request,
    env: null,
    relayStore: deps.relayStore,
    headers: deps.headers,
  });
};

const handleDebugRelay = (deps: OrchestratorDebugApiDeps): Response =>
  new Response(safeStringify({
    clients: Array.from(deps.relayStore.clients.keys()),
    profiles: Array.from(deps.relayStore.gossipProfiles.values()).map(entry => ({
      entityId: entry.profile.entityId,
      runtimeId: entry.profile.runtimeId,
      name: entry.profile.name ?? null,
      isHub: entry.profile.metadata?.isHub === true,
      lastUpdated: entry.profile.lastUpdated ?? 0,
    })),
    activeHubEntityIds: deps.relayStore.activeHubEntityIds,
    debugEvents: deps.relayStore.debugEvents.slice(-200),
  }), { headers: deps.headers });

type ActivityPageLike = {
  ok?: boolean;
  runtimeId?: string;
  latestHeight?: number;
  scannedFrames?: number;
  returned?: number;
  nextBeforeHeight: number | null;
  events: Array<Record<string, unknown>>;
};

const decodeActivityPage = (value: unknown): ActivityPageLike => {
  const page = requireBoundaryRecord(value, 'DEBUG_ACTIVITY_RESPONSE_INVALID');
  const events = page['events'];
  if (events !== undefined && !Array.isArray(events)) throw new Error('DEBUG_ACTIVITY_EVENTS_INVALID');
  const integer = (key: 'latestHeight' | 'scannedFrames' | 'returned'): number | undefined => {
    const raw = page[key];
    if (raw === undefined) return undefined;
    if (!Number.isSafeInteger(raw) || Number(raw) < 0) throw new Error(`DEBUG_ACTIVITY_${key.toUpperCase()}_INVALID`);
    return Number(raw);
  };
  const nextBeforeHeight = page['nextBeforeHeight'];
  if (nextBeforeHeight !== undefined && nextBeforeHeight !== null &&
      (!Number.isSafeInteger(nextBeforeHeight) || Number(nextBeforeHeight) < 0)) {
    throw new Error('DEBUG_ACTIVITY_NEXT_BEFORE_HEIGHT_INVALID');
  }
  if (page['ok'] !== undefined && typeof page['ok'] !== 'boolean') throw new Error('DEBUG_ACTIVITY_OK_INVALID');
  if (page['runtimeId'] !== undefined && typeof page['runtimeId'] !== 'string') throw new Error('DEBUG_ACTIVITY_RUNTIME_ID_INVALID');
  const latestHeight = integer('latestHeight');
  const scannedFrames = integer('scannedFrames');
  const returned = integer('returned');
  return {
    ...(page['ok'] === undefined ? {} : { ok: page['ok'] }),
    ...(page['runtimeId'] === undefined ? {} : { runtimeId: page['runtimeId'] }),
    ...(latestHeight === undefined ? {} : { latestHeight }),
    ...(scannedFrames === undefined ? {} : { scannedFrames }),
    ...(returned === undefined ? {} : { returned }),
    nextBeforeHeight: typeof nextBeforeHeight === 'number' ? nextBeforeHeight : null,
    events: (events ?? []).map(value => {
      const event = requireBoundaryRecord(value, 'DEBUG_ACTIVITY_EVENT_INVALID');
      requireBoundaryInteger(event['height'], 'DEBUG_ACTIVITY_EVENT_HEIGHT_INVALID', 1);
      return event;
    }),
  };
};

const handleDebugActivity = async (deps: OrchestratorDebugApiDeps): Promise<Response> => {
  let cursor: HubActivityCursor;
  try {
    cursor = parseHubActivityCursor(deps.url.searchParams.get('cursor'), deps.hubChildren.map(child => child.name));
  } catch (error) {
    if (!(error instanceof HubActivityCursorError)) throw error;
    return new Response(safeStringify({ error: error.message, code: error.code }), { status: 400, headers: deps.headers });
  }
  await deps.pollAllHubHealth();
  const limit = Math.max(1, Math.min(500, Math.floor(Number(deps.url.searchParams.get('limit') || '100'))));
  const hubPages: Array<ActivityPageLike & { hub: string }> = [];
  const failures: Array<{ hub: string; apiPort: number; error: string }> = [];

  await Promise.all(deps.hubChildren.map(async (child) => {
    const beforeHeight = cursor.get(child.name);
    if (beforeHeight === 0) return;
    if (!hasHealthyHubRuntime(child)) {
      // A Hub that is down is left out of a new reading, but one in the middle of it still owes its older events.
      if (beforeHeight !== undefined) failures.push({ hub: child.name, apiPort: child.apiPort, error: 'HUB_NOT_RUNNING' });
      return;
    }
    const query = new URLSearchParams(deps.url.searchParams);
    query.delete('cursor');
    if (beforeHeight !== undefined) query.set('beforeHeight', String(beforeHeight));
    const upstreamUrl = `http://${deps.hubApiHost}:${child.apiPort}${deps.pathname}?${query.toString()}`;
    try {
      const response = await fetch(upstreamUrl, { method: 'GET' });
      const text = await response.text();
      if (!response.ok) {
        failures.push({ hub: child.name, apiPort: child.apiPort, error: `HTTP ${response.status}: ${text.slice(0, 240)}` });
        return;
      }
      hubPages.push({ hub: child.name, ...decodeActivityPage(JSON.parse(text)) });
    } catch (error) {
      failures.push({
        hub: child.name,
        apiPort: child.apiPort,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }));

  const { events, next } = mergeHubActivity(hubPages, limit);
  const more = failures.length > 0 || [...next.values()].some(height => height > 0);

  return new Response(safeStringify({
    ok: failures.length === 0,
    partial: failures.length > 0,
    latestHeight: Math.max(0, ...hubPages.map((page) => Number(page.latestHeight || 0))),
    scannedFrames: hubPages.reduce((sum, page) => sum + Math.max(0, Number(page.scannedFrames || 0)), 0),
    returned: events.length,
    limit,
    // The next page is the same request with `cursor` set to this. A Hub that failed keeps its place in it.
    nextCursor: more ? formatHubActivityCursor(new Map([...cursor, ...next])) : null,
    hubs: hubPages.length,
    failures,
    events,
  }), { headers: deps.headers });
};

export const maybeHandleOrchestratorDebugApi = async (
  deps: OrchestratorDebugApiDeps,
): Promise<Response | null> => {
  const relayDebugResponse = await maybeHandleRelayDebugRequest({
    request: deps.request,
    pathname: deps.pathname,
    url: deps.url,
    headers: deps.headers,
    store: deps.relayStore,
    operatorAuthorized: deps.operatorAuthorized,
  });
  if (relayDebugResponse) return relayDebugResponse;
  if (deps.pathname === '/api/debug/entities') {
    return await handleDebugEntities(deps);
  }
  if (deps.pathname === '/api/gossip/profile') {
    return handleGossipProfile(deps);
  }
  if (deps.pathname === '/api/debug/activity' && deps.request.method === 'GET') {
    return await handleDebugActivity(deps);
  }
  if (deps.pathname === '/api/debug/relay') {
    return handleDebugRelay(deps);
  }
  return null;
};
