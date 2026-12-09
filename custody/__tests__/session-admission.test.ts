import { describe, expect, test } from 'bun:test';
import { createSessionCreationLimiter, isLoopbackCustodyPeer } from '../session-admission';

describe('custody session admission (#169)', () => {
  test('validates limiter options as positive safe integers', () => {
    const base = { windowMs: 1000, perClientLimit: 2, globalLimit: 5, maxTrackedClients: 10 };
    for (const key of ['windowMs', 'perClientLimit', 'globalLimit', 'maxTrackedClients'] as const) {
      expect(() => createSessionCreationLimiter({ ...base, [key]: Number.NaN })).toThrow(
        `CUSTODY_SESSION_LIMITER_OPTION_INVALID:${key}`,
      );
      expect(() => createSessionCreationLimiter({ ...base, [key]: 0 })).toThrow(
        `CUSTODY_SESSION_LIMITER_OPTION_INVALID:${key}`,
      );
      expect(() => createSessionCreationLimiter({ ...base, [key]: -1 })).toThrow(
        `CUSTODY_SESSION_LIMITER_OPTION_INVALID:${key}`,
      );
    }
  });

  test('fails closed on non-finite timestamps without poisoning window', () => {
    const allow = createSessionCreationLimiter({ windowMs: 1000, perClientLimit: 1, globalLimit: 5, maxTrackedClients: 10 });
    expect(allow('c1', Number.NaN)).toBe(false);
    expect(allow('c1', Number.POSITIVE_INFINITY)).toBe(false);
    expect(allow('c1', 1000)).toBe(true);
    expect(allow('c1', 1100)).toBe(false);
    expect(allow('c1', 2000)).toBe(true);
  });

  test('normalizes whitespace/case and accepts ::ffff:7f00:1 in isLoopbackCustodyPeer', () => {
    expect(isLoopbackCustodyPeer(' 127.0.0.1 ')).toBe(true);
    expect(isLoopbackCustodyPeer('::FFFF:127.0.0.1')).toBe(true);
    expect(isLoopbackCustodyPeer(' ::FFFF:7F00:1 ')).toBe(true);
    expect(isLoopbackCustodyPeer('192.168.1.1')).toBe(false);
  });
});
