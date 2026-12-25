import { describe, expect, spyOn, test } from 'bun:test';
import { safeStringify } from '../../../protocol/serialization';
import { maybeHandlePublicTestnetFaucet, maybeHandlePublicTestnetHubs, preparePublicTestnetFaucet } from '../../../node/api/server/faucet/public-testnet-proxy';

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

describe('test money of a local testnet node', () => {
  test('forwards the selected hub and only the public faucet fields to the fixed destination', async () => {
    const result = await preparePublicTestnetFaucet(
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

  test('keeps other deployments, methods and paths on their own node', async () => {
    for (const env of [{}, { ...testnetEnv, XLN_LOCAL_SIMULATION: 'true' }, { ...testnetEnv, XLN_LOCAL_INSTANCE_ID: '' }]) {
      expect(await preparePublicTestnetFaucet(post(), '127.0.0.1', env)).toBeNull();
    }
    expect(await preparePublicTestnetFaucet(post('/api/faucet/other'), '127.0.0.1', testnetEnv)).toBeNull();
    const get = new Request(`http://127.0.0.1:8080${path}`);
    expect(await preparePublicTestnetFaucet(get, '127.0.0.1', testnetEnv)).toBeNull();
  });

  test('requires a loopback peer and local browser origin', async () => {
    const requests: [Request, string][] = [
      [post(), '192.0.2.1'],
      [post(path, {}, 'https://example.test'), '127.0.0.1'],
      [new Request(`http://example.test${path}`, { method: 'POST' }), '127.0.0.1'],
    ];
    for (const [request, peer] of requests) {
      const result = await preparePublicTestnetFaucet(request, peer, testnetEnv);
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(403);
    }
  });

  test('enforces the pinned-network prohibition and exact caps before sending a request', async () => {
    const pinned = await preparePublicTestnetFaucet(post(), '127.0.0.1', {
      ...testnetEnv, XLN_JURISDICTIONS_SHA256: 'attached-network',
    });
    expect((pinned as Response).status).toBe(403);
    const tooLarge = await preparePublicTestnetFaucet(
      post(path, { amount: '100.000000000000000001' }), '127.0.0.1', testnetEnv,
    );
    expect((tooLarge as Response).status).toBe(413);
    const noHub = await preparePublicTestnetFaucet(post(path, { hubEntityId: undefined }), '127.0.0.1', testnetEnv);
    expect((noHub as Response).status).toBe(400);
  });
});

// The three requests that Assets sends for an empty wallet, word for word.
const signer = `0x${'d'.repeat(40)}`;
const buttons = {
  '/api/faucet/reserve': {
    userEntityId: payment.userEntityId, tokenId: 1, tokenSymbol: 'USDC', amount: '100', jurisdiction: 'Ethereum testnet',
  },
  '/api/faucet/gas': { userAddress: signer, jurisdiction: 'Ethereum testnet' },
  '/api/faucet/erc20': { userAddress: signer, tokenSymbol: 'USDC', amount: '100', jurisdiction: 'Ethereum testnet' },
};

describe('test money outside of an Account', () => {
  const press = (endpoint: string, body: unknown) => new Request(`http://localhost:8080${endpoint}?target=https://example.test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer private', 'idempotency-key': 'chosen-by-caller' },
    body: safeStringify(body),
  });

  test('each button of an own node reaches the faucet of the testnet once, with its own fields only', async () => {
    const sent: [string, RequestInit][] = [];
    // The site itself is outside of this test, so only its answer is given here.
    const site = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit) => {
      sent.push([url, init]);
      return Response.json({ success: true });
    }) as unknown as typeof fetch);
    try {
      for (const [endpoint, body] of Object.entries(buttons)) {
        sent.length = 0;
        const answer = await maybeHandlePublicTestnetFaucet(
          press(endpoint, { ...body, controlToken: 'private', url: 'https://example.test' }), '127.0.0.1', testnetEnv,
        );
        expect(await answer!.json()).toEqual({ success: true });
        expect(sent).toHaveLength(1);
        const [url, init] = sent[0]!;
        expect(url).toBe(`https://xln.finance${endpoint}`);
        expect([init.method, init.redirect, init.keepalive]).toEqual(['POST', 'error', false]);
        expect([...new Headers(init.headers).entries()]).toEqual([['content-type', 'application/json']]);
        expect(JSON.parse(String(init.body))).toEqual(body);
      }
    } finally {
      site.mockRestore();
    }
  });

  test('a lost answer is not asked for again, because the money may be on its way', async () => {
    let asked = 0;
    const site = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      asked += 1;
      throw new Error('socket closed');
    }) as unknown as typeof fetch);
    try {
      const answer = await maybeHandlePublicTestnetFaucet(press('/api/faucet/reserve', buttons['/api/faucet/reserve']), '127.0.0.1', testnetEnv);
      expect(answer!.status).toBe(502);
      expect(asked).toBe(1);
    } finally {
      site.mockRestore();
    }
  });

  test('refuses wrong and oversized fields and amounts above the public limits', async () => {
    const reserve = buttons['/api/faucet/reserve'];
    const gas = buttons['/api/faucet/gas'];
    const erc20 = buttons['/api/faucet/erc20'];
    const refused: [string, unknown, number][] = [
      ['/api/faucet/reserve', { ...reserve, userEntityId: signer }, 400],
      ['/api/faucet/reserve', { ...reserve, tokenId: '1' }, 400],
      ['/api/faucet/reserve', { ...reserve, tokenSymbol: 'A'.repeat(33) }, 400],
      ['/api/faucet/reserve', { ...reserve, amount: '100.1' }, 413],
      ['/api/faucet/erc20', { ...erc20, userAddress: `${signer}00` }, 400],
      ['/api/faucet/erc20', { ...erc20, jurisdiction: { name: 'Ethereum testnet' } }, 400],
      ['/api/faucet/erc20', { ...erc20, amount: '1'.repeat(81) }, 400],
      ['/api/faucet/gas', { ...gas, jurisdiction: 'n'.repeat(129) }, 400],
      ['/api/faucet/gas', { ...gas, jurisdiction: ' ' }, 400],
      ['/api/faucet/gas', { ...gas, amount: '0.2' }, 413],
    ];
    for (const [endpoint, body, status] of refused) {
      const result = await preparePublicTestnetFaucet(press(endpoint, body), '127.0.0.1', testnetEnv);
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(status);
    }
    for (const endpoint of Object.keys(buttons)) {
      const result = await preparePublicTestnetFaucet(press(endpoint, gas), '192.0.2.1', testnetEnv);
      expect((result as Response).status).toBe(403);
    }
  });

  test('tells a network without test money from one that is not reachable', async () => {
    const cases = [
      { endpoint: '/api/faucet/reserve', given: 400, body: { code: 'FAUCET_JURISDICTION_UNKNOWN', error: 'Unknown jurisdiction: acme' },
        status: 404, error: 'This network has no test money to give.' },
      { endpoint: '/api/faucet/gas', given: 500, body: { error: 'FAUCET_JURISDICTION_UNAVAILABLE:acme' },
        status: 503, error: 'The test network is not reachable right now. Try again in a minute.' },
    ] as const;
    let current: (typeof cases)[number] = cases[0];
    const site = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      return Response.json(current.body, { status: current.given });
    }) as unknown as typeof fetch);
    try {
      for (current of cases) {
        const { endpoint, status, error } = current;
        const answer = await maybeHandlePublicTestnetFaucet(
          press(endpoint, { ...buttons[endpoint], jurisdiction: 'acme' }), '127.0.0.1', testnetEnv,
        );
        expect(answer!.status).toBe(status);
        expect(await answer!.json()).toMatchObject({ error });
      }
    } finally {
      site.mockRestore();
    }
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
