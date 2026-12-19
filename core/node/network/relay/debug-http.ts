import { safeStringify } from '../../../protocol/serialization';
import {
  pushClientReport,
  pushDebugEvent,
  setDebugIncidentState,
  type RelayDebugIncidentState,
  type RelayStore,
} from './store';
import {
  allowUnauthenticatedClientReport,
  isClientPerfKind,
  isValidClientReportKind,
  queryClientReports,
  sanitizeClientReportPayload,
} from './client-reports';
import { requireBoundaryRecord, requireBoundaryUint } from '../../../protocol/boundary-validation';

export type RelayDebugHttpInput = {
  request: Request;
  pathname: string;
  url: URL;
  headers: HeadersInit;
  store: RelayStore;
  operatorAuthorized: boolean;
};

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const boundedString = (value: unknown, maxLength: number): string | undefined => {
  const text = optionalString(value);
  return text ? text.slice(0, maxLength) : undefined;
};

const optionalBoundaryRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? requireBoundaryRecord(value, 'RELAY_DEBUG_BODY_INVALID')
    : null;

const json = (
  input: RelayDebugHttpInput,
  body: unknown,
  status = 200,
): Response => new Response(safeStringify(body), { status, headers: input.headers });

const loopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';

const ingestOriginAllowed = (request: Request, operatorAuthorized: boolean): boolean => {
  const origin = request.headers.get('origin');
  // Require an explicit same-origin browser Origin for unauthenticated public ingest.
  if (!origin) return operatorAuthorized;
  try {
    const requestUrl = new URL(request.url);
    const originUrl = new URL(origin);
    if (
      originUrl.origin === requestUrl.origin ||
      (loopback(originUrl.hostname) && loopback(requestUrl.hostname))
    ) {
      return true;
    }
    const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const forwardedHost = request.headers.get('host')?.trim() || requestUrl.host;
    if ((forwardedProto === 'https' || forwardedProto === 'http') && forwardedHost) {
      return originUrl.origin === new URL(`${forwardedProto}://${forwardedHost}`).origin;
    }
    return false;
  } catch {
    return false;
  }
};

const handleEvents = (input: RelayDebugHttpInput): Response => {
  let last: number;
  try {
    last = Math.max(
      1,
      Math.min(5000, requireBoundaryUint(input.url.searchParams.get('last') ?? '200', 'DEBUG_EVENTS_LAST_INVALID')),
    );
  } catch {
    return json(input, { ok: false, error: 'DEBUG_EVENTS_LAST_INVALID' }, 400);
  }
  const event = input.url.searchParams.get('event') || undefined;
  const runtimeId = input.url.searchParams.get('runtimeId') || undefined;
  const from = input.url.searchParams.get('from') || undefined;
  const to = input.url.searchParams.get('to') || undefined;
  const msgType = input.url.searchParams.get('msgType') || undefined;
  const status = input.url.searchParams.get('status') || undefined;
  const since = Number(input.url.searchParams.get('since') || '0');
  let filtered = input.store.debugEvents;
  if (since > 0) filtered = filtered.filter(entry => entry.ts >= since);
  if (event) filtered = filtered.filter(entry => entry.event === event);
  if (runtimeId) {
    filtered = filtered.filter(entry =>
      entry.runtimeId === runtimeId || entry.from === runtimeId || entry.to === runtimeId,
    );
  }
  if (from) filtered = filtered.filter(entry => entry.from === from);
  if (to) filtered = filtered.filter(entry => entry.to === to);
  if (msgType) filtered = filtered.filter(entry => entry.msgType === msgType);
  if (status) filtered = filtered.filter(entry => entry.status === status);
  const events = filtered.slice(-last);
  return json(input, {
    ok: true,
    total: input.store.debugEvents.length,
    returned: events.length,
    serverTime: Date.now(),
    filters: { last, event, runtimeId, from, to, msgType, status, since: Number.isFinite(since) ? since : 0 },
    events,
  });
};

const handleMark = async (input: RelayDebugHttpInput): Promise<Response> => {
  if (!input.operatorAuthorized) {
    return json(input, { ok: false, error: 'OPERATOR_AUTH_REQUIRED' }, 403);
  }
  const body = optionalBoundaryRecord(await input.request.json().catch(() => null));
  const label = optionalString(body?.['label']);
  if (!label) return json(input, { ok: false, error: 'DEBUG_MARK_LABEL_REQUIRED' }, 400);
  const runtimeId = optionalString(body?.['runtimeId']);
  const entityId = optionalString(body?.['entityId']);
  const phase = optionalString(body?.['phase']);
  const details = body?.['details'] && typeof body['details'] === 'object'
    ? body['details']
    : undefined;
  pushDebugEvent(input.store, {
    event: 'e2e_phase',
    runtimeId,
    status: 'marked',
    details: { label, entityId, phase, details },
  });
  return json(input, { ok: true, label });
};

const handleBrowserIngest = async (input: RelayDebugHttpInput): Promise<Response> => {
  if (!ingestOriginAllowed(input.request, input.operatorAuthorized)) {
    return json(input, { ok: false, error: 'DEBUG_INGEST_ORIGIN_REJECTED' }, 403);
  }
  const declaredBytes = Number(input.request.headers.get('content-length') || '0');
  if (Number.isFinite(declaredBytes) && declaredBytes > 64 * 1024) {
    return json(input, { ok: false, error: 'DEBUG_INGEST_BODY_TOO_LARGE' }, 413);
  }
  const text = await input.request.text();
  if (new TextEncoder().encode(text).byteLength > 64 * 1024) {
    return json(input, { ok: false, error: 'DEBUG_INGEST_BODY_TOO_LARGE' }, 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json(input, { ok: false, error: 'DEBUG_INGEST_JSON_INVALID' }, 400);
  }
  const envelope = optionalBoundaryRecord(parsed);
  const events = envelope?.['events'];
  const records = Array.isArray(events) ? events : [parsed];
  if (records.length === 0 || records.length > 20) {
    return json(input, { ok: false, error: 'DEBUG_INGEST_EVENT_COUNT_INVALID' }, 400);
  }
  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return json(input, { ok: false, error: 'DEBUG_INGEST_EVENT_INVALID' }, 400);
    }
    const event = requireBoundaryRecord(item, 'DEBUG_INGEST_EVENT_INVALID');
    const message = boundedString(event['message'], 4000);
    if (!message) return json(input, { ok: false, error: 'DEBUG_INGEST_MESSAGE_REQUIRED' }, 400);
    const rawKind = boundedString(event['kind'], 80) ?? 'console_error';
    if (!isValidClientReportKind(rawKind)) {
      return json(input, { ok: false, error: 'DEBUG_INGEST_KIND_INVALID' }, 400);
    }
    const perfEvent = isClientPerfKind(rawKind);
    const kind = rawKind;
    const rawDuration = event['durationMs'];
    const durationMs =
      typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
        ? Math.floor(rawDuration)
        : undefined;
    const severity = event['severity'] === 'info' || event['severity'] === 'warn' || event['severity'] === 'error'
      ? event['severity']
      : (rawKind === 'perf_investigate' ? 'warn' : 'error');
    const runtimeId = boundedString(event['runtimeId'], 200);
    const entityId = boundedString(event['entityId'], 200);
    const code = boundedString(event['code'], 200);
    const action = boundedString(event['action'], 120);
    const phase = boundedString(event['phase'], 160);
    const tier = boundedString(event['tier'], 80);
    const route = boundedString(event['route'], 500);
    const sessionId = boundedString(event['sessionId'], 100);
    const build = boundedString(event['build'], 200);
    const stack = boundedString(event['stack'], 8000);
    const spans = sanitizeClientReportPayload(event['spans']);
    const env = sanitizeClientReportPayload(event['env']);
    const rawAt = event['at'];
    const clientAt =
      input.operatorAuthorized && typeof rawAt === 'number' && Number.isFinite(rawAt) && rawAt > 0
        ? Math.floor(rawAt)
        : undefined;

    // Persist every browser error, >=500ms investigate trace, and >=1000ms/stall dump
    // in the dedicated durable client-reports journal so gossip churn never evicts them.
    // Rate-limit unauthenticated public ingestion so bots cannot inflate memory or disk.
    if (input.operatorAuthorized || allowUnauthenticatedClientReport()) {
      pushClientReport(input.store, {
        kind,
        severity,
        message,
        code,
        action,
        phase,
        durationMs,
        tier,
        route,
        sessionId,
        runtimeId,
        entityId,
        build,
        stack,
        spans,
        env,
        ...(clientAt !== undefined ? { ts: clientAt } : {}),
      });
    }

    // Only socket-local/Bearer operator traffic (never spoofable Host headers) may
    // escalate non-perf browser errors into blocking server incidents.
    if (perfEvent || !input.operatorAuthorized) continue;

    pushDebugEvent(input.store, {
      event: 'browser_error',
      runtimeId,
      status: 'error',
      reason: code ?? kind,
      details: {
        source: 'browser',
        severity: 'error',
        kind,
        message,
        stack,
        route,
        sessionId,
        entityId,
        build,
        action,
        durationMs,
        phase,
        clientAt,
      },
    });
  }
  return json(input, { ok: true, accepted: records.length }, 202);
};

const handleReports = (input: RelayDebugHttpInput): Response => {
  if (!input.operatorAuthorized) {
    return json(input, { ok: false, error: 'OPERATOR_AUTH_REQUIRED' }, 403);
  }
  const kind = boundedString(input.url.searchParams.get('kind'), 80);
  const action = boundedString(input.url.searchParams.get('action'), 120);
  const minDurationMs = Number(input.url.searchParams.get('minDurationMs') || '0');
  const since = Number(input.url.searchParams.get('since') || '0');
  const limit = Number(input.url.searchParams.get('limit') || '100');
  const reports = queryClientReports(input.store.clientReports, { kind, action, minDurationMs, since, limit });
  return json(input, {
    ok: true,
    total: input.store.clientReports.length,
    returned: reports.length,
    reports,
  });
};

const handleIncidents = (input: RelayDebugHttpInput): Response => {
  const state = boundedString(input.url.searchParams.get('state'), 30);
  const runtimeId = boundedString(input.url.searchParams.get('runtimeId'), 200);
  const afterId = Math.max(0, Math.floor(Number(input.url.searchParams.get('afterId') || '0')));
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(input.url.searchParams.get('limit') || '200'))));
  const states = new Set<RelayDebugIncidentState>(['unread', 'acknowledged', 'resolved']);
  if (state && state !== 'open' && !states.has(state as RelayDebugIncidentState)) {
    return json(input, { ok: false, error: 'DEBUG_INCIDENT_STATE_INVALID' }, 400);
  }
  const incidents = Array.from(input.store.debugIncidents.values())
    .filter(incident => !state || (state === 'open' ? incident.state !== 'resolved' : incident.state === state))
    .filter(incident => !runtimeId || incident.runtimeId === runtimeId)
    .filter(incident => incident.lastEventId > afterId)
    .sort((left, right) => right.lastSeen - left.lastSeen)
    .slice(0, limit)
    .map(({ sample: _sample, ...incident }) => incident);
  return json(input, {
    ok: true,
    total: input.store.debugIncidents.size,
    returned: incidents.length,
    highestEventId: input.store.debugId,
    incidents,
  });
};

const handleIncidentState = async (input: RelayDebugHttpInput): Promise<Response> => {
  if (!input.operatorAuthorized) return json(input, { ok: false, error: 'OPERATOR_AUTH_REQUIRED' }, 403);
  const body = optionalBoundaryRecord(await input.request.json().catch(() => null));
  const fingerprint = boundedString(body?.['fingerprint'], 300);
  const stateValue = boundedString(body?.['state'], 30);
  const state: RelayDebugIncidentState | undefined = stateValue === 'unread' || stateValue === 'acknowledged' || stateValue === 'resolved'
    ? stateValue
    : undefined;
  const states = new Set<RelayDebugIncidentState>(['unread', 'acknowledged', 'resolved']);
  if (!fingerprint || !state || !states.has(state)) {
    return json(input, { ok: false, error: 'DEBUG_INCIDENT_STATE_INPUT_INVALID' }, 400);
  }
  try {
    return json(input, { ok: true, incident: setDebugIncidentState(input.store, fingerprint, state) });
  } catch (error) {
    return json(input, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }, 404);
  }
};

export const maybeHandleRelayDebugRequest = async (
  input: RelayDebugHttpInput,
): Promise<Response | null> => {
  if (input.pathname === '/api/debug/events' && input.request.method === 'GET') return handleEvents(input);
  if (input.pathname === '/api/debug/events/mark' && input.request.method === 'POST') return await handleMark(input);
  if (input.pathname === '/api/debug/events/ingest' && input.request.method === 'POST') {
    return await handleBrowserIngest(input);
  }
  if (input.pathname === '/api/debug/reports' && input.request.method === 'GET') return handleReports(input);
  if (input.pathname === '/api/debug/incidents' && input.request.method === 'GET') return handleIncidents(input);
  if (input.pathname === '/api/debug/incidents/state' && input.request.method === 'POST') {
    return await handleIncidentState(input);
  }
  return null;
};
