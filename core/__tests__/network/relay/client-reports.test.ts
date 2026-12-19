import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openClientReportJournal } from '../../../node/network/relay/client-reports';
import { maybeHandleRelayDebugRequest } from '../../../node/network/relay/debug-http';
import { createRelayStore } from '../../../node/network/relay/store';
import { requiresLocalNodeOperator } from '../../../node/api/server/control/node-http-access';
import { safeStringify } from '../../../protocol/serialization';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const callDebug = async (
  store: ReturnType<typeof createRelayStore>,
  path: string,
  init: RequestInit = {},
  operatorAuthorized = false,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const request = new Request(`https://xln.finance${path}`, init);
  const response = await maybeHandleRelayDebugRequest({
    request,
    pathname: new URL(request.url).pathname,
    url: new URL(request.url),
    headers: { 'content-type': 'application/json' },
    store,
    operatorAuthorized,
  });
  if (!response) throw new Error(`DEBUG_ROUTE_NOT_HANDLED:${path}`);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

test('same-origin POST ingest is public while GET reports stays operator-only', () => {
  expect(requiresLocalNodeOperator(new URL('https://xln.finance/api/debug/events/ingest'))).toBe(false);
  expect(requiresLocalNodeOperator(new URL('https://xln.finance/api/debug/reports'))).toBe(true);
  expect(requiresLocalNodeOperator(new URL('https://xln.finance/api/debug/incidents'))).toBe(true);
});

test('perf investigate, hard debug and stall dumps persist durably without polluting server incidents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-client-reports-'));
  tempDirs.push(dir);
  const journalPath = join(dir, 'client-reports.jsonl');
  const journal = openClientReportJournal(journalPath);
  const store = createRelayStore('prod-relay', {
    initialClientReports: journal.initialReports,
    initialClientReportSeq: journal.lastId,
    clientReportSink: report => journal.record(report),
  });

  const ingest = await callDebug(store, '/api/debug/events/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://xln.finance' },
    body: safeStringify({
      events: [
        {
          kind: 'perf_investigate',
          action: 'faucet',
          durationMs: 650,
          phase: 'wait_receipt',
          message: 'SLOW_ACTION_INVESTIGATE:faucet:650ms',
          spans: [{ step: 'send', startMs: 0, durationMs: 650 }],
        },
        {
          kind: 'action_stalled',
          action: 'open_test_wallet',
          durationMs: 1050,
          tier: 'hard_debug_1s',
          phase: 'Starting your runtime',
          message: 'ACTION_STALLED:open_test_wallet:1050ms',
          env: { online: true, heldLocks: ['exclusive:xln-active-runtime'], secret: 'should-redact' },
        },
      ],
    }),
  });
  expect(ingest).toMatchObject({ status: 202, body: { ok: true, accepted: 2 } });
  expect(store.debugIncidents.size).toBe(0);

  // Reload journal across restart.
  const reloaded = openClientReportJournal(journalPath);
  expect(reloaded.initialReports).toHaveLength(2);
  const store2 = createRelayStore('prod-relay', {
    initialClientReports: reloaded.initialReports,
    initialClientReportSeq: reloaded.lastId,
  });
  const queried = await callDebug(store2, '/api/debug/reports?minDurationMs=1000', {}, true);
  expect(queried.status).toBe(200);
  const reports = queried.body['reports'] as Array<Record<string, unknown>>;
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({
    kind: 'action_stalled',
    action: 'open_test_wallet',
    durationMs: 1050,
  });
  expect(safeStringify(reports[0]?.['env'])).not.toContain('should-redact');

  // Unauthorized GET /api/debug/reports is rejected even at the handler boundary.
  const denied = await callDebug(store2, '/api/debug/reports', {}, false);
  expect(denied).toMatchObject({ status: 403, body: { ok: false, error: 'OPERATOR_AUTH_REQUIRED' } });

  // Spoofed loopback Host with no Origin must be rejected for unauthenticated callers.
  const spoofedReq = new Request('http://127.0.0.1:8080/api/debug/events/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1' },
    body: safeStringify({ events: [{ kind: 'console_error', message: 'SPOOFED_NO_ORIGIN' }] }),
  });
  const spoofedRes = await maybeHandleRelayDebugRequest({
    request: spoofedReq,
    pathname: '/api/debug/events/ingest',
    url: new URL(spoofedReq.url),
    headers: { 'content-type': 'application/json' },
    store: store2,
    operatorAuthorized: false,
  });
  expect(spoofedRes?.status).toBe(403);

  // Nginx-proxied HTTPS origin is accepted, foreign origins are rejected, and remote console_error
  // enters clientReports without creating blocking server incidents.
  const proxiedReq = new Request('http://127.0.0.1:8080/api/debug/events/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'xln.finance',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.10',
      origin: 'https://xln.finance',
    },
    body: safeStringify({
      events: [{ kind: 'console_error', message: 'VISITOR_EXT_NOISE', route: '/ui/' }],
    }),
  });
  const proxiedRes = await maybeHandleRelayDebugRequest({
    request: proxiedReq,
    pathname: '/api/debug/events/ingest',
    url: new URL(proxiedReq.url),
    headers: { 'content-type': 'application/json' },
    store: store2,
    operatorAuthorized: false,
  });
  expect(proxiedRes?.status).toBe(202);
  expect(store2.debugIncidents.size).toBe(0);
  expect(store2.clientReports.some(entry => entry.message === 'VISITOR_EXT_NOISE')).toBe(true);

  const foreignReq = new Request('http://127.0.0.1:8080/api/debug/events/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'xln.finance',
      'x-forwarded-proto': 'https',
      origin: 'https://attacker.example',
    },
    body: safeStringify({ events: [{ kind: 'console_error', message: 'BLOCKED' }] }),
  });
  const foreignRes = await maybeHandleRelayDebugRequest({
    request: foreignReq,
    pathname: '/api/debug/events/ingest',
    url: new URL(foreignReq.url),
    headers: { 'content-type': 'application/json' },
    store: store2,
    operatorAuthorized: false,
  });
  expect(foreignRes?.status).toBe(403);

  // Unknown kind is rejected with 400 and null at/durationMs never coerce to 0.
  const badKind = await callDebug(store2, '/api/debug/events/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://xln.finance' },
    body: safeStringify({ events: [{ kind: 'custom_err', message: 'BAD' }] }),
  });
  expect(badKind).toMatchObject({ status: 400, body: { ok: false, error: 'DEBUG_INGEST_KIND_INVALID' } });

  const nullFields = await callDebug(store2, '/api/debug/events/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://xln.finance' },
    body: safeStringify({ events: [{ kind: 'console_error', message: 'NULL_NUMS', at: null, durationMs: null }] }),
  });
  expect(nullFields.status).toBe(202);
  const storedNull = store2.clientReports.find(entry => entry.message === 'NULL_NUMS');
  expect(storedNull?.durationMs).toBeUndefined();
  expect((storedNull?.ts ?? 0) > 1_700_000_000_000).toBe(true);
});
