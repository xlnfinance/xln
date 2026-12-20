import { expect, test } from 'bun:test';
import { resolveRequestClientIp } from '../../../node/api/server/network/relay-direct';
import { isLocalOperatorRequest } from '../../../node/api/server/health/redaction';
import { createHubApiRoutes } from '../../../node/orchestrator/hub/hub-api-routes';
import type { HubChild } from '../../../node/orchestrator/orchestrator-types';
import { createOrchestratorAdmission } from '../../../node/orchestrator/server/http-admission';
import { hubProxyHeaders, hubResponseHeaders } from '../../../node/orchestrator/proxy';

const loopback = '127.0.0.1';
const make = (ip: string, path: string) => new Request('https://localhost' + path, {
  headers: { 'x-forwarded-for': '192.0.2.31, ' + ip },
});

test('proxy carries only the selected peer and preserves public status and retry delay', () => {
  const request = make('192.0.2.4', '/api/account');
  for (const peer of [loopback, '192.0.2.5']) {
    const headers = hubProxyHeaders(request, req => resolveRequestClientIp(req, peer));
    const forwarded = new Request(request.url, { headers });
    expect(resolveRequestClientIp(forwarded, loopback)).toBe(peer === loopback ? '192.0.2.4' : peer);
    expect(isLocalOperatorRequest(forwarded, loopback)).toBe(false);
  }
  const busy = new Response(null, { status: 429, headers: { 'Retry-After': '3' } });
  expect(hubResponseHeaders(busy)['retry-after']).toBe('3');
});

test('an authorized account status request reaches the hub as its local operator', async () => {
  const hub = Bun.serve({
    hostname: loopback,
    port: 0,
    fetch: (request, server) => new Response(null, {
      status: isLocalOperatorRequest(request, server.requestIP(request)?.address ?? null) ? 200 : 403,
    }),
  });
  try {
    const { handleHubAccountRequest } = createHubApiRoutes({
      host: loopback,
      getHubChildByEntityId: () => ({ apiPort: hub.port }) as HubChild,
      pollAllHubHealth: async () => {},
      proxyHubApi: async () => new Response(null, { status: 500 }),
    });
    const request = make('192.0.2.4', '/api/hub/account-status?hubEntityId=0x01&counterpartyEntityId=0x02');
    const response = await handleHubAccountRequest(request, new URL(request.url), {});
    expect(response?.status).toBe(200);
  } finally {
    hub.stop(true);
  }
});

test('pending recovery bodies stay bounded across windows without blocking API, RPC or operator', () => {
  const admit = createOrchestratorAdmission();
  const take = (ip: number, path = '/api/watchtower-proxy', now = 1_000, operator = false) => {
    const req = make('192.0.2.' + ip, path);
    return admit(req, new URL(req.url), loopback, operator, now);
  };
  const held = Array.from({ length: 16 }, (_, i) => take(i % 4));
  expect(held.every(slot => typeof slot === 'function')).toBe(true);
  const full = take(5, undefined, 2_000);
  expect(full).toBeInstanceOf(Response);
  if (!(full instanceof Response)) throw new Error('expected 429');
  expect(full.status).toBe(429);
  expect(full.headers.get('retry-after')).toBe('1');
  for (const path of ['/api/health', '/api/tokens', '/rpc2', '/ui/']) expect(typeof take(0, path)).toBe('function');
  expect(typeof take(0, undefined, 2_000, true)).toBe('function');
  const free = held[0]!;
  if (typeof free !== 'function') throw new Error('expected slot');
  free();
  free();
  expect(take(1, undefined, 2_001)).toBeInstanceOf(Response);
  expect(typeof take(5, undefined, 2_001)).toBe('function');
  expect(take(0, undefined, 2_001)).toBeInstanceOf(Response);
});

test('eight wallets on one address can poll health together without using their API quota', () => {
  const admit = createOrchestratorAdmission();
  const poll = (path: string) => {
    const req = make('192.0.2.1', path);
    return admit(req, new URL(req.url), loopback, false, 1_000);
  };
  const health = Array.from({ length: 8 }, () => poll('/api/health'));
  expect(health.every(slot => typeof slot === 'function')).toBe(true);
  expect(poll('/api/health')).toBeInstanceOf(Response);
  expect(typeof poll('/api/info')).toBe('function');
});
