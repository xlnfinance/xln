import { describe, expect, test } from 'bun:test';
import { rejectUnsafeCustodyMutation } from '../http-security';

describe('rejectUnsafeCustodyMutation', () => {
  test('accepts same-origin JSON request', () => {
    const req = new Request('http://127.0.0.1:4100/sessions', {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:4100',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json; charset=utf-8',
      },
    });
    expect(rejectUnsafeCustodyMutation(req, '127.0.0.1')).toBeNull();
  });

  test('rejects opaque null origin even on non-HTTP request URL', () => {
    const req = new Request('data:text/plain,hello', {
      method: 'POST',
      headers: {
        origin: 'null',
        'content-type': 'application/json',
      },
    });
    expect(rejectUnsafeCustodyMutation(req, '127.0.0.1')).toEqual({
      status: 403,
      code: 'CUSTODY_ORIGIN_FORBIDDEN',
    });
  });

  test('uses first hop of comma-separated x-forwarded-proto from loopback proxy', () => {
    const req = new Request('http://custody.example/sessions', {
      method: 'POST',
      headers: {
        origin: 'https://custody.example',
        'x-forwarded-proto': 'https, http',
        'sec-fetch-site': 'Same-Origin',
        'content-type': 'application/json',
      },
    });
    expect(rejectUnsafeCustodyMutation(req, '127.0.0.1')).toBeNull();
  });

  test('ignores x-forwarded-proto from non-loopback peer', () => {
    const req = new Request('http://custody.example/sessions', {
      method: 'POST',
      headers: {
        origin: 'https://custody.example',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
      },
    });
    expect(rejectUnsafeCustodyMutation(req, '203.0.113.10')).toEqual({
      status: 403,
      code: 'CUSTODY_ORIGIN_FORBIDDEN',
    });
  });
});
