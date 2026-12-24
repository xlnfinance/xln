import { describe, expect, spyOn, test } from 'bun:test';
import { safeStringify } from '../../../protocol/serialization';
import { maybeHandlePublicTestnetHubs, preparePublicTestnetOffchainFaucet } from '../../../node/api/server/faucet/public-testnet-proxy';

const testnetEnv = {
  XLN_PUBLIC_TESTNET_FAUCET_PROXY: '1',
  XLN_LOCAL_SIMULATION: 'false',
  XLN_LOCAL_INSTANCE_ID: 'testnet-daemon',
};
const path = '/api/faucet/offchain';
const payment = {
  userEntityId: `0x${'a'.repeat(64)}`,
  userRuntimeId: `0x${'b'.repeat(40)}`,
  hubEntityId: `0x${'c'.repeat(64)}`,
  tokenId: 1,
  amount: '0.2500',
};
const post = (endpoint = path, overrides: Record<string, unknown> = {}, origin = 'http://127.0.0.1:8080') =>
  new Request(`http://127.0.0.1:8080${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      authorization: 'Bearer local-control-token',
      cookie: 'local-session=private',
    },
    body: safeStringify({ ...payment, ...overrides }),
  });

describe('local daemon public testnet offchain faucet', () => {
  test('forwards the selected hub and only the public faucet fields to the fixed destination', async () => {
    const result = await preparePublicTestnetOffchainFaucet(
      post(`${path}?target=https://example.test`, { controlToken: 'private', runtimeSeed: 'private' }),
      '127.0.0.1',
      testnetEnv,
    );
    expect(result).toBeInstanceOf(Request);
    if (!(result instanceof Request)) throw new Error('Expected upstream request');
    expect(result.url).toBe('https://xln.finance/api/faucet/offchain');
    expect(result.method).toBe('POST');
    expect(result.redirect).toBe('error');
    expect([...result.headers.entries()]).toEqual([['content-type', 'application/json']]);
    expect(await result.json()).toEqual(payment);
  });

  test('keeps other deployments, methods and faucet endpoints on their own node', async () => {
    for (const env of [{}, { ...testnetEnv, XLN_LOCAL_SIMULATION: 'true' }, { ...testnetEnv, XLN_LOCAL_INSTANCE_ID: '' }]) {
      expect(await preparePublicTestnetOffchainFaucet(post(), '127.0.0.1', env)).toBeNull();
    }
    expect(await preparePublicTestnetOffchainFaucet(post('/api/faucet/reserve'), '127.0.0.1', testnetEnv)).toBeNull();
    const get = new Request(`http://127.0.0.1:8080${path}`);
    expect(await preparePublicTestnetOffchainFaucet(get, '127.0.0.1', testnetEnv)).toBeNull();
  });

  test('requires a loopback peer and local browser origin', async () => {
    const requests: [Request, string][] = [
      [post(), '192.0.2.1'],
      [post(path, {}, 'https://example.test'), '127.0.0.1'],
      [new Request(`http://example.test${path}`, { method: 'POST' }), '127.0.0.1'],
    ];
    for (const [request, peer] of requests) {
      const result = await preparePublicTestnetOffchainFaucet(request, peer, testnetEnv);
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(403);
    }
  });

  test('enforces the pinned-network prohibition and exact caps before sending a request', async () => {
    const pinned = await preparePublicTestnetOffchainFaucet(post(), '127.0.0.1', {
      ...testnetEnv, XLN_JURISDICTIONS_SHA256: 'attached-network',
    });
    expect((pinned as Response).status).toBe(403);
    const tooLarge = await preparePublicTestnetOffchainFaucet(
      post(path, { amount: '100.000000000000000001' }), '127.0.0.1', testnetEnv,
    );
    expect((tooLarge as Response).status).toBe(413);
    const noHub = await preparePublicTestnetOffchainFaucet(post(path, { hubEntityId: undefined }), '127.0.0.1', testnetEnv);
    expect((noHub as Response).status).toBe(400);
  });
});

describe('hubs of a local testnet node', () => {
  const ask = (query = '', origin?: string) =>
    new Request(`http://localhost:8080/api/hubs${query}`, { headers: origin ? { origin } : {} });

  test('come from the site, which alone knows its own hubs and who is online', async () => {
    const listed = { ok: true, count: 1, hubs: [{ name: 'H1', online: true, roleSource: 'operator-config' }] };
    const asked: string[] = [];
    let answer = () => Response.json(listed);
    // The site itself is outside of this test, so only its answer is given here.
    const site = spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
      asked.push(url);
      return answer();
    }) as unknown as typeof fetch);
    try {
      const response = await maybeHandlePublicTestnetHubs(ask('?includeOffline=1&target=https://example.test'), '127.0.0.1', testnetEnv);
      expect(await response!.json()).toEqual(listed);
      expect((await maybeHandlePublicTestnetHubs(ask(), '127.0.0.1', testnetEnv))!.status).toBe(200);
      expect(asked).toEqual(['https://xln.finance/api/hubs?includeOffline=1', 'https://xln.finance/api/hubs']);
      answer = () => new Response('<html>', { headers: { 'content-type': 'text/html' } });
      expect((await maybeHandlePublicTestnetHubs(ask(), '127.0.0.1', testnetEnv))!.status).toBe(502);
      asked.length = 0;
      expect((await maybeHandlePublicTestnetHubs(ask('', 'https://example.test'), '127.0.0.1', testnetEnv))!.status).toBe(403);
      expect((await maybeHandlePublicTestnetHubs(ask(), '192.0.2.1', testnetEnv))!.status).toBe(403);
      expect(await maybeHandlePublicTestnetHubs(ask(), '127.0.0.1', { ...testnetEnv, XLN_LOCAL_SIMULATION: 'true' })).toBeNull();
      expect(await maybeHandlePublicTestnetHubs(ask(), '127.0.0.1', {})).toBeNull();
      expect(asked).toEqual([]);
    } finally {
      site.mockRestore();
    }
  });
});
