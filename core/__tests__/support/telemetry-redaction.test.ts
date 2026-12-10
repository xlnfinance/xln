import { describe, expect, test } from 'bun:test';

import { redactTelemetryValue } from '../../support/telemetry-redaction';

describe('telemetry redaction hardening', () => {
  test('redacts ArrayBuffer, DataView, Error.cause, and additional credential keys', () => {
    const buf = new ArrayBuffer(16);
    expect(redactTelemetryValue(buf)).toBe('[BINARY_REDACTED:16]');
    expect(redactTelemetryValue(new DataView(buf))).toBe('[BINARY_REDACTED:16]');

    const cause = new Error('failed with api_key=sk_live_12345');
    const err = new Error('outer failure', { cause });
    const redactedErr = redactTelemetryValue(err) as { cause?: { message: string } };
    expect(redactedErr.cause?.message).toBe('failed with api_key=[REDACTED]');

    const creds = redactTelemetryValue({
      password: 'hunter2',
      apiKey: 'secret-key',
      accessToken: 'tok-123',
      cookie: 'sid=abc',
      safe: 'ok',
    }) as Record<string, unknown>;
    expect(creds.password).toBe('[REDACTED]');
    expect(creds.apiKey).toBe('[REDACTED]');
    expect(creds.accessToken).toBe('[REDACTED]');
    expect(creds.cookie).toBe('[REDACTED]');
    expect(creds.safe).toBe('ok');
  });

  test('does not throw on Symbol or null-prototype Map keys or NaN depth with cyclic objects', () => {
    const m = new Map<unknown, unknown>([
      [Symbol('k'), 'Bearer supersecret'],
      [Object.create(null), 'xlnra1.secret.token'],
    ]);
    const redactedMap = redactTelemetryValue(m) as unknown[][];
    expect(redactedMap[0]![1]).toBe('Bearer [REDACTED]');
    expect(redactedMap[1]![1]).toBe('[REDACTED]');

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(redactTelemetryValue(cyclic, '', Number.NaN)).toBe('[DEPTH_LIMIT]');
  });
});
