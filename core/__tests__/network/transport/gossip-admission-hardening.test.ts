import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createGossipProfileAdmission } from '../../../node/api/server/network/gossip-admission';

describe('gossip-admission security hardening', () => {
  it('enforces per-client and global limits and rotates after windowMs', () => {
    const admission = createGossipProfileAdmission(1_000, 2, 3);
    assert.equal(admission.retryAfterSeconds, 1);
    assert.equal(admission.admit('client-a', 1_000), true);
    assert.equal(admission.admit('client-a', 1_001), true);
    assert.equal(admission.admit('client-a', 1_002), false);
    assert.equal(admission.admit('client-b', 1_003), true);
    assert.equal(admission.admit('client-c', 1_004), false);
    assert.equal(admission.admit('client-a', 2_000), true);
  });

  it('rejects invalid windowMs, perClientLimit, and globalLimit configs', () => {
    for (const badWindow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1000' as unknown as number]) {
      assert.throws(() => createGossipProfileAdmission(badWindow, 2, 3), /GOSSIP_ADMISSION_WINDOW_MS_INVALID/);
    }
    for (const badLimit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2' as unknown as number]) {
      assert.throws(() => createGossipProfileAdmission(1_000, badLimit, 3), /GOSSIP_ADMISSION_PER_CLIENT_LIMIT_INVALID/);
      assert.throws(() => createGossipProfileAdmission(1_000, 2, badLimit), /GOSSIP_ADMISSION_GLOBAL_LIMIT_INVALID/);
    }
  });

  it('supports zero limits as strict deny-all', () => {
    const zeroClient = createGossipProfileAdmission(1_000, 0, 10);
    assert.equal(zeroClient.admit('client-a', 1_000), false);
    const zeroGlobal = createGossipProfileAdmission(1_000, 10, 0);
    assert.equal(zeroGlobal.admit('client-a', 1_000), false);
  });

  it('fails closed on non-finite, negative, or non-number timestamps', () => {
    const admission = createGossipProfileAdmission(1_000, 2, 3);
    assert.equal(admission.admit('client-a', Number.NaN), false);
    assert.equal(admission.admit('client-a', Number.POSITIVE_INFINITY), false);
    assert.equal(admission.admit('client-a', Number.NEGATIVE_INFINITY), false);
    assert.equal(admission.admit('client-a', -1), false);
    assert.equal(admission.admit('client-a', '1000' as unknown as number), false);
    assert.equal(admission.admit('client-a', 0), true);
  });

  it('does not reset rate-limit counters on clock rollback', () => {
    const admission = createGossipProfileAdmission(1_000, 1, 2);
    assert.equal(admission.admit('client-a', 5_000), true);
    assert.equal(admission.admit('client-a', 5_001), false);
    // Clock rollback must NOT wipe counters to bypass rate limit
    assert.equal(admission.admit('client-a', 4_500), false);
    assert.equal(admission.admit('client-b', 4_500), true);
    assert.equal(admission.admit('client-c', 4_500), false);
    // Rotates only once forward window expires
    assert.equal(admission.admit('client-a', 6_000), true);
  });

  it('handles Symbol, null-prototype, blank, and non-string clientId safely without throwing', () => {
    const admission = createGossipProfileAdmission(1_000, 2, 10);
    assert.equal(admission.admit(Symbol('s') as unknown as string, 1_000), true);
    assert.equal(admission.admit(Object.create(null) as unknown as string, 1_001), true);
    // Both normalize to 'unknown', so third unknown-like input is rate-limited
    assert.equal(admission.admit('   ', 1_002), false);
    assert.equal(admission.admit({} as unknown as string, 1_003), false);
  });
});
