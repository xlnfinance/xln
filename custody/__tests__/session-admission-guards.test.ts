import { describe, expect, test } from 'bun:test';
import { createSessionCreationLimiter, isLoopbackCustodyPeer } from '../session-admission';

describe('custody session admission rate limiter guards', () => {
  test('rejects NaN / non-positive limiter options at construction time', () => {
    const valid = { windowMs: 60_000, perClientLimit: 5, globalLimit: 20, maxTrackedClients: 100 };
    expect(() => createSessionCreationLimiter({ ...valid, windowMs: Number.NaN })).toThrow(
      'CUSTODY_SESSION_LIMITER_OPTION_INVALID:windowMs',
    );
    expect(() => createSessionCreationLimiter({ ...valid, globalLimit: Number.NaN })).toThrow(
      'CUSTODY_SESSION_LIMITER_OPTION_INVALID:globalLimit',
    );
    expect(() => createSessionCreationLimiter({ ...valid, perClientLimit: 0 })).toThrow(
      'CUSTODY_SESSION_LIMITER_OPTION_INVALID:perClientLimit',
    );
    expect(() => createSessionCreationLimiter({ ...valid, maxTrackedClients: -1 })).toThrow(
      'CUSTODY_SESSION_LIMITER_OPTION_INVALID:maxTrackedClients',
    );
  });

  test('fails closed on non-finite timestamps without poisoning client window', () => {
    const allow = createSessionCreationLimiter({
      windowMs: 1000,
      perClientLimit: 1,
      globalLimit: 10,
      maxTrackedClients: 10,
    });
    expect(allow('client-a', Number.NaN)).toBe(false);
    expect(allow('client-a', Number.POSITIVE_INFINITY)).toBe(false);
    // Client must not be poisoned by the rejected NaN call and should work normally afterward.
    expect(allow('client-a', 1000)).toBe(true);
    expect(allow('client-a', 1500)).toBe(false);
    expect(allow('client-a', 2000)).toBe(true);
  });

  test('normalizes case/whitespace and IPv6-mapped loopback addresses', () => {
    expect(isLoopbackCustodyPeer('127.0.0.1')).toBe(true);
    expect(isLoopbackCustodyPeer('::1')).toBe(true);
    expect(isLoopbackCustodyPeer('::FFFF:127.0.0.1')).toBe(true);
    expect(isLoopbackCustodyPeer('::ffff:7f00:1')).toBe(true);
    expect(isLoopbackCustodyPeer(' 127.0.0.1 ')).toBe(true);
    expect(isLoopbackCustodyPeer('10.0.0.1')).toBe(false);
  });
});
