import { expect, test } from 'bun:test';
import { createHubHttpAdmission } from '../../../node/orchestrator/hub/node/http-admission';

const remote = '192.0.2.1';
const local = '127.0.0.1';
const http = new Request('http://hub/api/lending/state');
const health = new Request('http://hub/api/health');
const upgrade = (path: string, headers = {}) =>
  new Request('http://hub' + path, { headers: { upgrade: 'websocket', ...headers } });
const direct = upgrade('/ws');
const rpc = upgrade('/rpc');

const gate = () => {
  let pressure = false;
  const admit = createHubHttpAdmission(() => pressure);
  const enter = (request: Request, ip = remote, now = 1_000, admin = false) =>
    admit(request, new URL(request.url), ip, admin ? () => true : null, now);
  return {
    overload() { pressure = true; },
    allow(...args: Parameters<typeof enter>) {
      const result = enter(...args);
      if (result instanceof Response) throw new Error('Unexpected HTTP ' + result.status);
      return result;
    },
    deny(...args: Parameters<typeof enter>) {
      const result = enter(...args);
      if (!(result instanceof Response)) throw new Error('Expected admission refusal');
      expect(result.status).toBe(429);
      expect(result.headers.get('Retry-After')).toBe('1');
    },
  };
};

test('pressure preserves health, operator control, direct reconnects and existing RPC', () => {
  const { allow, deny, overload } = gate();
  const open = allow(rpc);
  if (open.type !== 'rpc') throw new Error('Expected RPC slot');
  overload();
  deny(http);
  deny(rpc);
  deny(upgrade('/rpc', { 'x-forwarded-for': local }), remote);
  deny(upgrade('/rpc', { forwarded: 'for=_xln_public_proxy' }), local);
  allow(health).release();
  allow(direct).release();
  allow(http, local).release();
  allow(rpc, remote, 1_000, true).release();
  expect(open.admitMessage('x', 1_000)).toBe(true);
  open.release();
});

test('HTTP concurrency survives window rollover and frees each slot only once', () => {
  const { allow, deny } = gate();
  const first = allow(http);
  for (let i = 1; i < 32; i++) allow(http);
  deny(http, remote, 2_000);
  first.release();
  first.release();
  allow(http, remote, 2_000);
  deny(http, remote, 2_000);
  for (let i = 2; i <= 8; i++) {
    for (let j = 0; j < 32; j++) allow(http, '192.0.2.' + i, 2_000);
  }
  deny(http, '192.0.2.9', 2_000);
  allow(health, remote, 2_000).release();
});

test('direct upgrade limits are independent of HTTP, RPC and a 5000-peer localhost burst', () => {
  const { allow, deny } = gate();
  for (let i = 0; i < 8; i++) {
    const ip = '192.0.2.' + (i + 1);
    for (let j = 0; j < 128; j++) allow(direct, ip).release();
    deny(direct, ip);
  }
  deny(direct, '192.0.2.9');
  allow(rpc).release();
  allow(http).release();
  for (let i = 0; i < 5_000; i++) allow(direct, local).release();
  allow(direct, remote, 2_000).release();
});

test('RPC sockets share the client frame budget across reconnects', () => {
  const { allow, deny } = gate();
  const first = allow(rpc);
  if (first.type !== 'rpc') throw new Error('Expected RPC slot');
  for (let i = 1; i < 16; i++) allow(rpc);
  deny(rpc, remote, 2_000);
  for (let i = 0; i < 512; i++) expect(first.admitMessage('x', 2_000)).toBe(true);
  first.release();
  const next = allow(rpc, remote, 2_000);
  if (next.type !== 'rpc') throw new Error('Expected RPC slot');
  expect(next.admitMessage('x', 2_000)).toBe(false);
  expect(next.admitMessage('x', 3_000)).toBe(true);
  next.release();
});

test('over-budget authorization attempts stop before credential verification', () => {
  const admit = createHubHttpAdmission(() => true);
  let checks = 0;
  const verify = () => { checks++; return false; };
  const url = new URL(http.url);
  for (let i = 0; i < 300; i++) admit(http, url, remote, verify, 1_000);
  expect(checks).toBe(256);
  admit(http, url, remote, verify, 2_000);
  expect(checks).toBe(257);
});
