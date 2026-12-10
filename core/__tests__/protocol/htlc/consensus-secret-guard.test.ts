import { describe, expect, test } from 'bun:test';

import { assertNoConsensusVisibleHtlcPaymentSecrets } from '../../../protocol/htlc/consensus-secret-guard';
import type { EntityTx } from '../../../types/entity-tx';

describe('assertNoConsensusVisibleHtlcPaymentSecrets', () => {
  test('accepts clean htlcPayment payloads without secret fields', () => {
    const clean = [
      { type: 'htlcPayment', data: { hashlock: '0xabc', ciphertext: '0xdef', nested: new Map([['k', 'v']]) } },
    ] as unknown as EntityTx[];
    expect(() => assertNoConsensusVisibleHtlcPaymentSecrets(clean)).not.toThrow();
  });

  test('rejects secret own property attached to Map or Set instances', () => {
    const mapWithSecret = Object.assign(new Map([['ok', 1]]), { secret: '0xdeadbeef' });
    expect(() =>
      assertNoConsensusVisibleHtlcPaymentSecrets([
        { type: 'htlcPayment', data: { meta: mapWithSecret } },
      ] as unknown as EntityTx[]),
    ).toThrow('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');

    const setWithSecret = Object.assign(new Set(['ok']), { secret: '0xdeadbeef' });
    expect(() =>
      assertNoConsensusVisibleHtlcPaymentSecrets([
        { type: 'htlcPayment', data: { meta: setWithSecret } },
      ] as unknown as EntityTx[]),
    ).toThrow('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
  });

  test('rejects inherited prototype secret property', () => {
    const inherited = Object.create({ secret: '0xdeadbeef' });
    expect(() =>
      assertNoConsensusVisibleHtlcPaymentSecrets([
        { type: 'htlcPayment', data: inherited },
      ] as unknown as EntityTx[]),
    ).toThrow('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
  });

  test('handles null/missing tx.data on entityCommand and propose without TypeError', () => {
    const malformed = [
      { type: 'entityCommand', data: null },
      { type: 'propose', data: null },
      { type: 'propose', data: { action: { type: 'entity_transaction', data: null } } },
    ] as unknown as EntityTx[];
    expect(() => assertNoConsensusVisibleHtlcPaymentSecrets(malformed)).not.toThrow();
  });
});
