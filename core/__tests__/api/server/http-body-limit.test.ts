import { describe, expect, test } from 'bun:test';
import {
  API_BODY_MAX_BYTES,
  WATCHTOWER_PROXY_BODY_MAX_BYTES,
  enforceApiBodyLimit,
} from '../../../node/api/server/http-body-limit';
import {
  readBoundedBodyBytes,
  readBoundedBodyText,
} from '../../../support/net/http-body-limit';

describe('API recovery transport limits', () => {
  test('real HTTP accepts a 2 MiB recovery request while ordinary commands retain 1 MiB', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0, maxRequestBodySize: WATCHTOWER_PROXY_BODY_MAX_BYTES,
      async fetch(request) {
        const rejected = await enforceApiBodyLimit(request);
        return rejected ?? Response.json({ bytes: (await request.arrayBuffer()).byteLength });
      },
    });
    try {
      const body = 'x'.repeat(2 * API_BODY_MAX_BYTES);
      const allowed = await fetch(new URL('/api/watchtower-proxy', server.url), { method: 'PUT', body });
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual({ bytes: body.length });
      const blocked = await fetch(new URL('/api/control', server.url), { method: 'POST', body });
      expect(blocked.status).toBe(413);
      expect(await blocked.json()).toMatchObject({ error: 'API_BODY_TOO_LARGE', maxBytes: API_BODY_MAX_BYTES });
    } finally { server.stop(true); }
  });
  test('streamed command body cannot bypass the cap by omitting Content-Length', async () => {
    const request = new Request('http://localhost/api/control', {
      method: 'POST', body: new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(API_BODY_MAX_BYTES + 1)); controller.close();
      } }),
    });
    expect((await enforceApiBodyLimit(request))?.status).toBe(413);
  });
  test('small bodies preserve their original content and Request identity', async () => {
    const request = new Request('http://localhost/api/control', { method: 'POST', body: '{"amount":"100"}' });
    expect(await enforceApiBodyLimit(request)).toBeNull();
    expect(await request.json()).toEqual({ amount: '100' });
  });
});

test('a malformed server timeout env fails startup instead of becoming NaN', () => {
  // TOKEN_CATALOG_TIMEOUT_MS / XLN_STARTUP_STEP_TIMEOUT_MS used Number(raw):
  // a typo became NaN and every startup step timed out immediately.
  const child = Bun.spawnSync({
    cmd: [process.execPath, '-e', `await import('${import.meta.dir}/../../../node/api/server/catalog/tokens.ts')`],
    env: { ...process.env, TOKEN_CATALOG_TIMEOUT_MS: '6s' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(child.exitCode).not.toBe(0);
  expect(child.stderr.toString()).toContain('ENV_POSITIVE_INTEGER_INVALID:TOKEN_CATALOG_TIMEOUT_MS:6s');
});


const post = (path: string, length: number): Request => new Request(`http://127.0.0.1${path}`, {
  method: 'POST', body: new Uint8Array(length),
});

describe('server body limits at the canonical streamed boundary', () => {
  test('the reported 1,102,884-byte wallet backup and the exact proxy ceiling are accepted', async () => {
    expect(await enforceApiBodyLimit(post('/api/watchtower-proxy', 1_102_884))).toBeNull();
    expect(await enforceApiBodyLimit(post('/api/watchtower-proxy', WATCHTOWER_PROXY_BODY_MAX_BYTES))).toBeNull();
  });

  test('the proxy refuses one byte over its ceiling without Content-Length', async () => {
    expect((await enforceApiBodyLimit(post('/api/watchtower-proxy', WATCHTOWER_PROXY_BODY_MAX_BYTES + 1)))?.status).toBe(413);
  });

  test('other routes retain the ordinary 1 MiB limit', async () => {
    expect(await enforceApiBodyLimit(post('/api/faucet/offchain', API_BODY_MAX_BYTES))).toBeNull();
    expect((await enforceApiBodyLimit(post('/api/faucet/offchain', API_BODY_MAX_BYTES + 1)))?.status).toBe(413);
    expect((await enforceApiBodyLimit(post('/rpc', 1_102_884)))?.status).toBe(413);
  });
});

describe('shared bounded streaming body readers', () => {
  test('readBoundedBodyBytes cancels stream on overflow and enforces declared content-length', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.enqueue(new Uint8Array([5, 6, 7, 8]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request('http://127.0.0.1/test', { method: 'POST', body: stream });
    await expect(
      readBoundedBodyBytes(req, {
        maxBytes: 5,
        onTooLarge: (bytes, max) => new Error(`TOO_LARGE:${bytes}:${max}`),
      }),
    ).rejects.toThrow('TOO_LARGE:8:5');
    expect(cancelled).toBe(true);

    const declared = new Request('http://127.0.0.1/test', {
      method: 'POST',
      headers: { 'content-length': '100' },
      body: 'hi',
    });
    await expect(
      readBoundedBodyBytes(declared, {
        maxBytes: 10,
        onTooLarge: (bytes, max) => new Error(`TOO_LARGE:${bytes}:${max}`),
      }),
    ).rejects.toThrow('TOO_LARGE:100:10');
  });

  test('readBoundedBodyText enforces requireBody, overflow cancel, and fatal UTF-8', async () => {
    const empty = new Request('http://127.0.0.1/empty', { method: 'POST' });
    await expect(
      readBoundedBodyText(empty, {
        maxBytes: 16,
        requireBody: true,
        onMissingBody: () => new Error('MISSING_BODY'),
        onTooLarge: () => new Error('TOO_LARGE'),
      }),
    ).rejects.toThrow('MISSING_BODY');

    const badUtf8 = new Request('http://127.0.0.1/bad', {
      method: 'POST',
      body: new Uint8Array([0xff, 0xfe]),
    });
    await expect(
      readBoundedBodyText(badUtf8, {
        maxBytes: 16,
        fatalUtf8: true,
        onTooLarge: () => new Error('TOO_LARGE'),
        onInvalidUtf8: () => new Error('BAD_UTF8'),
      }),
    ).rejects.toThrow('BAD_UTF8');

    const ok = new Request('http://127.0.0.1/ok', { method: 'POST', body: 'hello-xln' });
    expect(
      await readBoundedBodyText(ok, {
        maxBytes: 16,
        fatalUtf8: true,
        onTooLarge: () => new Error('TOO_LARGE'),
      }),
    ).toBe('hello-xln');
  });
});
