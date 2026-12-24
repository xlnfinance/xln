import { describe, expect, test } from 'bun:test';

import { safeStringify } from '../../protocol/serialization';
import { redactQaSecretText } from '../../qa/redact';
import { redactTelemetryValue } from '../../support/telemetry-redaction';

// Invented values. Every row carries the same marker, so a survivor is easy to find.
const LEAK = 'invented-value-9f3c';
const TEXTS = [
  `adminToken=${LEAK}`,
  `access_token: ${LEAK}`,
  `refresh-token=${LEAK}`,
  `readToken="${LEAK} with spaces"`,
  `XLN_QA_ADMIN_TOKEN=${LEAK}`,
  `apiKey=${LEAK}`,
  `VENDOR_API_KEY=${LEAK}`,
  `authSeed=${LEAK}`,
  `radapterAuthSeed: ${LEAK}`,
  `password=${LEAK}`,
  `Authorization: Basic ${LEAK}`,
  `Authorization: Bearer ${LEAK}`,
  `connect https://user:${LEAK}@rpc.example/path`,
  `connect wss://${LEAK}@relay.example`,
  `body {"token":"${LEAK}","height":7}`,
  `body ${safeStringify(safeStringify({ adminToken: LEAK, height: 7 }))}`,
  `body {"secret": "a\\"${LEAK}"}`,
  `cut {"apiKey":"${LEAK}`,
];

describe('secrets never reach a log or a report', () => {
  for (const [name, redact] of [
    ['telemetry', (text: string) => String(redactTelemetryValue(text))],
    ['qa', redactQaSecretText],
  ] as const) {
    test.each(TEXTS)(`${name}: %s`, text => {
      const redacted = redact(text);
      expect(redacted).not.toContain(LEAK);
      expect(redacted).toContain('[REDACTED]');
    });

    test(`${name} keeps what is not a secret`, () => {
      for (const text of [
        'tokenId=1 amount=5 height: 7', 'GET https://rpc.example/path?a=b@c', 'authority=0x11 tokens: 3',
        '{"tokenId":1,"tokens":[1,2]}',
      ]) expect(redact(text)).toBe(text);
      expect(redact(`{"token":"${LEAK}","height":7}`)).toBe('{"token":"[REDACTED]","height":7}');
    });
  }

  test('a hostile text of 256 KB is read in linear time', () => {
    const size = 256 * 1024;
    for (const unit of ['a', 'a.', 'a_', '\\', '"', '://a', '"token":[', 'token="', '"token":\'', 'token: ', ' ']) {
      const text = unit.repeat(size / unit.length);
      const started = performance.now();
      redactTelemetryValue(text);
      redactQaSecretText(text);
      expect(performance.now() - started, unit).toBeLessThan(2_000);
    }
  }, 60_000);

  test('telemetry hides a whole field by its name, however it is spelled', () => {
    const names = [
      'adminToken', 'accessToken', 'refreshToken', 'readToken', 'apiKey', 'api_key', 'authSeed', 'radapterAuthSeed',
      'XLN_QA_READ_TOKEN', 'password', 'bearer-token', 'hankoData', 'rawInput', 'signatures',
    ];
    const redacted = redactTelemetryValue({ tokenId: 1, nested: Object.fromEntries(names.map(name => [name, LEAK])) });
    expect(redacted).toEqual({ tokenId: 1, nested: Object.fromEntries(names.map(name => [name, '[REDACTED]'])) });
  });
});
