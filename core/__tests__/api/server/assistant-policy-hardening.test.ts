import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSameOriginAssistantRequest,
  normalizeAssistantClientId,
  readAssistantProxyConfig,
  resolveAssistantDirectClientIp,
  resolveAssistantRateClientId,
} from '../../../node/api/server/assistant/policy';

describe('assistant policy security hardening', () => {
  it('rejects cross-protocol Origin downgrade and mixed-case Sec-Fetch-Site cross-site headers', () => {
    const downgradeReq = new Request('https://app.example.com/api/assistant', {
      method: 'POST',
      headers: { origin: 'http://app.example.com' },
    });
    assert.equal(isSameOriginAssistantRequest(downgradeReq), false);

    const mixedCaseCrossSite = new Request('https://app.example.com/api/assistant', {
      method: 'POST',
      headers: { 'sec-fetch-site': ' Cross-Site ' },
    });
    assert.equal(isSameOriginAssistantRequest(mixedCaseCrossSite), false);

    const validSameOrigin = new Request('https://app.example.com/api/assistant', {
      method: 'POST',
      headers: { origin: 'https://app.example.com' },
    });
    assert.equal(isSameOriginAssistantRequest(validSameOrigin), true);
  });

  it('rejects unsafe integers (> MAX_SAFE_INTEGER) in readAssistantProxyConfig', () => {
    const prev = process.env['XLN_ASSISTANT_PER_CLIENT_RATE_LIMIT'];
    try {
      process.env['XLN_ASSISTANT_PER_CLIENT_RATE_LIMIT'] = '1e30';
      assert.throws(() => readAssistantProxyConfig(), /must be a positive integer/);
    } finally {
      if (prev === undefined) delete process.env['XLN_ASSISTANT_PER_CLIENT_RATE_LIMIT'];
      else process.env['XLN_ASSISTANT_PER_CLIENT_RATE_LIMIT'] = prev;
    }
  });

  it('normalizes IPv6 loopback casing when resolving forwarded rate-limit client ID', () => {
    const req = new Request('https://app.example.com/api/assistant', {
      headers: { 'x-real-ip': '203.0.113.10' },
    });
    assert.equal(resolveAssistantRateClientId(req, '::FFFF:127.0.0.1'), '203.0.113.10');
    assert.equal(resolveAssistantRateClientId(req, '198.51.100.5'), '198.51.100.5');
  });

  it('handles null server and Symbol/null-proto client IDs without throwing TypeError', () => {
    const req = new Request('https://app.example.com/api/assistant');
    assert.equal(resolveAssistantDirectClientIp(null, req), 'direct');
    assert.equal(resolveAssistantDirectClientIp(undefined, req), 'direct');
    assert.equal(normalizeAssistantClientId(Symbol('x') as unknown as string), 'direct');
    assert.equal(normalizeAssistantClientId(Object.create(null) as unknown as string), 'direct');
    assert.equal(resolveAssistantRateClientId(req, Symbol('ip') as unknown as string), 'direct');
  });
});
