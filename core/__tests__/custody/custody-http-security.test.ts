import { expect, test } from 'bun:test';

import { rejectUnsafeCustodyMutation } from '../../../custody/http-security';

const request = (headers: Record<string, string>, url = 'https://custody.xln.finance/api/withdraw'): Request => new Request(
  url,
  { method: 'POST', headers, body: '{}' },
);

const origin = 'https://custody.xln.finance';
const forbidden = { status: 403, code: 'CUSTODY_ORIGIN_FORBIDDEN' } as const;

test('custody mutation accepts only same-origin JSON', () => {
  const json = { origin, 'content-type': 'application/json; charset=utf-8' };
  expect(rejectUnsafeCustodyMutation(request({ ...json, 'sec-fetch-site': 'same-origin' }), origin)).toBeNull();
  expect(rejectUnsafeCustodyMutation(request({ ...json, origin: 'https://evil.xln.finance' }), origin)).toEqual(forbidden);
  expect(rejectUnsafeCustodyMutation(request({ 'content-type': 'application/json' }), origin)).toEqual(forbidden);
  expect(rejectUnsafeCustodyMutation(request({ ...json, 'sec-fetch-site': 'same-site' }), origin)).toEqual({
    status: 403,
    code: 'CUSTODY_FETCH_SITE_FORBIDDEN',
  });
  expect(rejectUnsafeCustodyMutation(request({ origin, 'content-type': 'text/plain' }), origin)).toEqual({
    status: 415,
    code: 'CUSTODY_JSON_REQUIRED',
  });
});

test('a forwarded header or the request address cannot replace the configured origin', () => {
  const headers = {
    origin: 'http://custody.xln.finance',
    'x-forwarded-proto': 'http',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };
  expect(rejectUnsafeCustodyMutation(request(headers, 'http://custody.xln.finance/api/withdraw'), origin)).toEqual(forbidden);
  expect(rejectUnsafeCustodyMutation(request({ ...headers, origin }, 'http://127.0.0.1:8087/api/withdraw'), origin)).toBeNull();
});
