import { describe, expect, test } from 'bun:test';

import { buildHttp402Challenge, withXlnHttp402 } from './http402';

const RECIPIENT = `0x${'11'.repeat(32)}`;

describe('http402 gate hardening', () => {
  test('sanitizeHeaderParam falls back to xln-api when realm is non-string at runtime', () => {
    const challenge = buildHttp402Challenge({
      recipientEntityId: RECIPIENT,
      tokenId: 1,
      pricePerCall: '0.01',
      realm: 12345 as unknown as string,
    });
    expect(challenge.headers['WWW-Authenticate']).toContain('realm="xln-api"');
  });

  test('withXlnHttp402 requires strict boolean true from verifyReceipt (rejects truthy non-booleans)', async () => {
    const gated = withXlnHttp402(
      {
        recipientEntityId: RECIPIENT,
        tokenId: 1,
        pricePerCall: '0.01',
        verifyReceipt: () => ('ok' as unknown as boolean),
      },
      () => new Response('paid-content', { status: 200 }),
    );
    const req = new Request('https://api.example.com/v1/infer', {
      headers: { 'x-xln-receipt': 'rcpt_valid_12345678' },
    });
    const res = await gated(req);
    expect(res.status).toBe(402);
  });

  test('withXlnHttp402 handles relative or malformed request.url without throwing TypeError', async () => {
    const gated = withXlnHttp402(
      {
        recipientEntityId: RECIPIENT,
        tokenId: 1,
        pricePerCall: '0.01',
        verifyReceipt: () => false,
      },
      () => new Response('paid-content', { status: 200 }),
    );
    const fakeReq = {
      url: '/v1/infer?foo=bar',
      method: 'POST',
      headers: new Headers(),
    } as unknown as Request;
    const res = await gated(fakeReq);
    expect(res.status).toBe(402);
  });
});
