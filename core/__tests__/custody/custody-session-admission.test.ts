import { describe, expect, test } from 'bun:test';
import {
  createSessionCreationLimiter,
  resolveCustodySessionClientId,
} from '../../../custody/session-admission';
import { CustodyStore } from '../../../custody/store';

describe('custody session admission', () => {
  test('bounds creation globally, per client, and by tracked client count', () => {
    const allow = createSessionCreationLimiter({
      windowMs: 1_000,
      perClientLimit: 2,
      globalLimit: 3,
      maxTrackedClients: 2,
    });
    expect(allow('a', 1_000)).toBeTrue();
    expect(allow('a', 1_001)).toBeTrue();
    expect(allow('a', 1_002)).toBeFalse();
    expect(allow('b', 1_003)).toBeTrue();
    expect(allow('c', 1_004)).toBeFalse();
    expect(allow('c', 2_001)).toBeTrue();
  });

  test('trusts proxy client identity only from a loopback peer when CUSTODY_TRUST_PROXY=1', () => {
    const headers = {
      host: 'custody.xln.finance',
      'x-real-ip': '203.0.113.8',
    };
    const request = new Request('http://custody.xln.finance/api/reset-session', { headers });
    const prev = process.env['CUSTODY_TRUST_PROXY'];
    try {
      delete process.env['CUSTODY_TRUST_PROXY'];
      expect(resolveCustodySessionClientId(request, '127.0.0.1')).toBe('127.0.0.1');
      process.env['CUSTODY_TRUST_PROXY'] = '1';
      expect(resolveCustodySessionClientId(request, '127.0.0.1')).toBe('203.0.113.8');
      expect(resolveCustodySessionClientId(request, '198.51.100.7')).toBe('198.51.100.7');
    } finally {
      if (prev === undefined) delete process.env['CUSTODY_TRUST_PROXY'];
      else process.env['CUSTODY_TRUST_PROXY'] = prev;
    }
  });

  test('expires eight-hour login rows without removing funded wallet identities', () => {
    const store = new CustodyStore(':memory:', { maxSessions: 2 });
    try {
      const runtime = '0x' + '15'.repeat(20);
      const { userId } = store.openWalletSession(runtime, 'funded-token');
      store.creditDeposit({
        eventKey: 'deposit-1', userId, tokenId: 1, amountMinor: 1n, description: 'funded',
        fromEntityId: 'source', hashlock: 'hashlock', frameHeight: 1, createdAt: Date.now(),
      });
      store.createSession('active-token', 'active-user');
      expect(() => store.createSession('overflow', 'new-user')).toThrow('CUSTODY_SESSION_CAPACITY_REACHED');
      const cutoff = Date.now() - 8 * 60 * 60 * 1000;
      store.db.run('UPDATE sessions SET created_at=? WHERE token=?', [cutoff, 'funded-token']);
      expect(store.getSessionByToken('funded-token')).toBeNull();
      store.createSession('replacement', 'new-user');
      expect(store.getSessionByToken('active-token')?.userId).toBe('active-user');
      expect(store.userExists(userId)).toBeTrue();
      store.deleteSession('replacement');
      expect(store.openWalletSession(runtime, 'fresh-token').userId).toBe(userId);
      expect(store.getBalanceAmount(userId, 1)).toBe(1n);
    } finally {
      store.close();
    }
  });
});
