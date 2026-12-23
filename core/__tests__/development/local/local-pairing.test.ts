import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { verifyRuntimeAdapterAuthCredential } from '../../../node/api/runtime-adapter/security/auth';
import { createLocalPairingController, isTrustedLocalPairingOrigin } from '../../../node/api/server/ownership/local-pairing';
import { safeStringify } from '../../../protocol/serialization';
import type { RuntimeReplica } from '../../../runtime/types';

const CONTROL_TOKEN = 'control-token-that-is-longer-than-thirty-two-bytes';
const AUTH_SEED = 'runtime-auth-seed-that-is-longer-than-thirty-two-bytes';
const RUNTIME_ID = `0x${'ab'.repeat(32)}`;
const previousAuthSeed = process.env['XLN_RADAPTER_AUTH_SEED'];

beforeAll(() => {
  process.env['XLN_RADAPTER_AUTH_SEED'] = AUTH_SEED;
});

afterAll(() => {
  if (previousAuthSeed === undefined) delete process.env['XLN_RADAPTER_AUTH_SEED'];
  else process.env['XLN_RADAPTER_AUTH_SEED'] = previousAuthSeed;
});

const env = { runtimeId: RUNTIME_ID } as RuntimeReplica;

const issueRequest = (token = CONTROL_TOKEN): Request => new Request(
  'http://localhost:8080/api/local-pairing/issue',
  { method: 'POST', headers: { authorization: `Bearer ${token}` } },
);

const consumeRequest = (pairingToken: string, origin = 'http://localhost:8080'): Request => new Request(
  'http://localhost:8080/api/local-pairing/consume',
  {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ pairingToken }),
  },
);

describe('local runtime pairing', () => {
  test('a server without the launcher reports pairing off and exposes no pairing actions', async () => {
    const controller = createLocalPairingController();
    const read = (action: string, method: string) => {
      const path = '/api/local-pairing/' + action;
      return controller.handle(new Request('http://localhost:8080' + path, { method }), path, null);
    };
    const status = await read('status', 'GET');
    expect(status?.status).toBe(200);
    expect(await status?.json()).toEqual({ ok: true, enabled: false, ready: false });
    for (const action of ['issue', 'consume', 'status']) expect(await read(action, 'POST')).toBeNull();
  });

  test('launcher status remains available until the runtime is ready for RPC', async () => {
    const controller = createLocalPairingController({ controlToken: CONTROL_TOKEN, instanceId: 'limit', version: 'test' });
    const path = '/api/local-pairing/status';
    for (const runtime of [null, env]) {
      const status = await controller.handle(new Request('http://localhost:8080' + path), path, runtime);
      expect(status?.status).toBe(200);
      expect(await status?.json()).toMatchObject({ ok: true, ready: runtime !== null });
    }
  });

  test('accepts only a same-origin browser exchange', () => {
    expect(isTrustedLocalPairingOrigin(consumeRequest('token'))).toBe(true);
    expect(isTrustedLocalPairingOrigin(consumeRequest('token', 'https://evil.example'))).toBe(false);
  });

  test('answers the pending-pairing limit with a typed 429, never a throw', async () => {
    // The handler runs before the server's request try/catch; a throw reached
    // Bun's default error page.
    const controller = createLocalPairingController({ controlToken: CONTROL_TOKEN, instanceId: 'limit', version: 'test' });
    for (let index = 0; index < 16; index += 1) {
      expect((await controller.handle(issueRequest(), '/api/local-pairing/issue', env))?.status).toBe(200);
    }
    const limited = await controller.handle(issueRequest(), '/api/local-pairing/issue', env);
    expect(limited?.status).toBe(429);
    expect(await limited?.json()).toEqual({ ok: false, error: 'LOCAL_PAIRING_LIMIT_REACHED' });
  });

  test('answers a missing capability seed with a typed 503 and keeps the one-shot token', async () => {
    // The seed failure used to throw after the token was consumed and was
    // reported as a client 400 picked from the error text.
    const controller = createLocalPairingController({ controlToken: CONTROL_TOKEN, instanceId: 'seed', version: 'test' });
    const issued = await controller.handle(issueRequest(), '/api/local-pairing/issue', env);
    const { pairingToken } = await issued?.json() as { pairingToken: string };
    delete process.env['XLN_RADAPTER_AUTH_SEED'];
    try {
      const missing = await controller.handle(consumeRequest(pairingToken), '/api/local-pairing/consume', env);
      expect(missing?.status).toBe(503);
      expect(await missing?.json()).toEqual({ ok: false, error: 'LOCAL_PAIRING_RUNTIME_AUTH_SEED_MISSING' });
    } finally {
      process.env['XLN_RADAPTER_AUTH_SEED'] = AUTH_SEED;
    }
    const consumed = await controller.handle(consumeRequest(pairingToken), '/api/local-pairing/consume', env);
    expect(consumed?.status).toBe(200);
  });

  test('rejects malformed and oversized bodies with typed client errors', async () => {
    const controller = createLocalPairingController({ controlToken: CONTROL_TOKEN, instanceId: 'body', version: 'test' });
    const send = (body: string) => controller.handle(new Request('http://localhost:8080/api/local-pairing/consume', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:8080', 'sec-fetch-site': 'same-origin' },
      body,
    }), '/api/local-pairing/consume', env);
    const malformed = await send('{not json');
    expect(malformed?.status).toBe(400);
    expect(await malformed?.json()).toEqual({ ok: false, error: 'LOCAL_PAIRING_BODY_INVALID' });
    const oversized = await send(safeStringify({ pairingToken: 'x'.repeat(5_000) }));
    expect(oversized?.status).toBe(413);
    expect(await oversized?.json()).toEqual({ ok: false, error: 'LOCAL_PAIRING_BODY_TOO_LARGE' });
  });

  test('exchanges one CLI-issued token for one real runtime capability', async () => {
    const controller = createLocalPairingController({
      controlToken: CONTROL_TOKEN,
      instanceId: 'test-instance',
      version: '0.1.16',
    });

    const unauthorized = await controller.handle(
      issueRequest('wrong-control-token-that-is-long-enough'),
      '/api/local-pairing/issue',
      env,
    );
    expect(unauthorized?.status).toBe(401);

    const issued = await controller.handle(issueRequest(), '/api/local-pairing/issue', env);
    expect(issued?.status).toBe(200);
    const issuedBody = await issued!.json() as { pairingToken: string };

    const consumed = await controller.handle(
      consumeRequest(issuedBody.pairingToken),
      '/api/local-pairing/consume',
      env,
    );
    expect(consumed?.status).toBe(200);
    const body = await consumed!.json() as {
      manifest: { entries: Array<{ wsUrl: string; access: string; token: string }> };
    };
    const entry = body.manifest.entries[0]!;
    expect(entry.wsUrl).toBe('ws://localhost:8080/rpc');
    expect(entry.access).toBe('admin');
    expect(verifyRuntimeAdapterAuthCredential(AUTH_SEED, entry.token, { audience: RUNTIME_ID })?.level).toBe('admin');

    const replayed = await controller.handle(
      consumeRequest(issuedBody.pairingToken),
      '/api/local-pairing/consume',
      env,
    );
    expect(replayed?.status).toBe(401);
  });
});
