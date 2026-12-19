import { expect, test } from 'bun:test';
import { openingExpired } from '../../../../api/server/hosted-wallet/cross-j/accounts';
import { hostedCrossJDuration } from '../../../../api/server/hosted-wallet/cross-j/intent';

test('13-04: a longer wallet grant cannot extend the signed Cross-J opening', () => {
  const expiresAt = Date.parse('2026-12-16T22:08:50.881Z');
  const ready = expiresAt - 24_848;
  const grant = ready + 155_409;
  expect(openingExpired(true, expiresAt, ready, ready)).toBe(false);
  expect(openingExpired(true, expiresAt, ready, expiresAt - 1)).toBe(false);
  expect(openingExpired(true, expiresAt, ready, expiresAt)).toBe(true);
  expect(openingExpired(true, expiresAt, expiresAt, ready)).toBe(true);
  expect(openingExpired(true, undefined, ready, ready)).toBe(true);
  for (const time of ['22:08:53.239', '22:09:01.594', '22:09:09.980', '22:09:16.346', '22:09:22.700']) {
    const now = Date.parse(`2026-12-16T${time}Z`);
    expect(now).toBeLessThan(grant);
    expect(openingExpired(true, expiresAt, ready, now)).toBe(true);
    expect(openingExpired(false, expiresAt, ready, now)).toBe(false);
  }
});

test('13-06: keep the opening live through the measured 102 seconds without extending the grant', () => {
  const start = Date.parse('2026-12-17T17:21:36.883Z');
  const committed = start + 101_926;
  const grant = start + 246_040;
  const end = start + hostedCrossJDuration(grant, start);
  expect(end - committed).toBe(138_074);
  expect(openingExpired(true, end, committed, start + 121_000)).toBe(false);
  expect(openingExpired(true, end, committed, end)).toBe(true);
  expect(hostedCrossJDuration(start + 180_000, start)).toBe(179_000);
  expect(hostedCrossJDuration(start + 31_000, start)).toBe(30_000);
  expect(() => hostedCrossJDuration(start + 30_999, start)).toThrow('HOSTED_CROSS_J_QUOTE_EXPIRING');
});
