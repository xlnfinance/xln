import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { enforceApiBodyLimit, API_BODY_MAX_BYTES } from './http-body-limit';

describe('enforceApiBodyLimit hardening', () => {
  test('rejects huge Content-Length exceeding MAX_SAFE_INTEGER immediately with 413', async () => {
    const req = new Request('http://localhost/api/test', {
      method: 'POST',
      headers: { 'content-length': '99999999999999999999' },
      body: 'hi',
    });
    const res = await enforceApiBodyLimit(req);
    assert.ok(res);
    assert.equal(res.status, 413);
    const json = await res.json() as { error: string; maxBytes: number };
    assert.equal(json.error, 'API_BODY_TOO_LARGE');
    assert.equal(json.maxBytes, API_BODY_MAX_BYTES);
  });

  test('rejects malformed or negative Content-Length with 400', async () => {
    for (const bad of ['-1', 'abc', '10, 20', '1e5', '']) {
      const req = new Request('http://localhost/api/test', {
        method: 'POST',
        headers: { 'content-length': bad },
        body: 'hi',
      });
      const res = await enforceApiBodyLimit(req);
      assert.ok(res, `expected 400 for content-length=${JSON.stringify(bad)}`);
      assert.equal(res.status, 400);
    }
  });

  test('allows small valid POST body under limit', async () => {
    const req = new Request('http://localhost/api/test', {
      method: 'POST',
      headers: { 'content-length': '5' },
      body: 'hello',
    });
    const res = await enforceApiBodyLimit(req);
    assert.equal(res, null);
  });

  test('rejects streamed body exceeding limit even without Content-Length', async () => {
    const big = new Uint8Array(API_BODY_MAX_BYTES + 16);
    const req = new Request('http://localhost/api/test', {
      method: 'POST',
      body: big,
    });
    const res = await enforceApiBodyLimit(req);
    assert.ok(res);
    assert.equal(res.status, 413);
  });
});
