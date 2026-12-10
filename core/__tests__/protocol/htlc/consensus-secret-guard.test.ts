import { describe, expect, test } from 'bun:test';
import { assertNoConsensusVisibleHtlcPaymentSecrets } from '../../../protocol/htlc/consensus-secret-guard';
import type { EntityTx } from '../../../types/entity-tx';

describe('assertNoConsensusVisibleHtlcPaymentSecrets', () => {
  test('allows clean htlcPayment transactions without secret fields', () => {
    const txs = [
      {
        type: 'htlcPayment',
        data: {
          amount: 100n,
          hashlock: `0x${'ab'.repeat(32)}`,
          route: ['0x1', '0x2'],
        },
      },
    ] as unknown as EntityTx[];
    expect(() => assertNoConsensusVisibleHtlcPaymentSecrets(txs)).not.toThrow();
  });

  test('rejects top-level secret field attached directly to htlcPayment tx', () => {
    const txs = [
      {
        type: 'htlcPayment',
        secret: `0x${'ff'.repeat(32)}`,
        data: { amount: 100n },
      },
    ] as unknown as EntityTx[];
    expect(() => assertNoConsensusVisibleHtlcPaymentSecrets(txs)).toThrow(
      'HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN',
    );
  });

  test('rejects expando secret property attached to Map or Set inside htlcPayment', () => {
    const mapWithExpando = new Map<string, string>([['k', 'v']]);
    (mapWithExpando as unknown as Record<string, unknown>).secret = `0x${'11'.repeat(32)}`;
    const setWithExpando = new Set<string>(['v']);
    (setWithExpando as unknown as Record<string, unknown>).secret = `0x${'22'.repeat(32)}`;

    expect(() =>
      assertNoConsensusVisibleHtlcPaymentSecrets([
        { type: 'htlcPayment', data: { meta: mapWithExpando } },
      ] as unknown as EntityTx[]),
    ).toThrow('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');

    expect(() =>
      assertNoConsensusVisibleHtlcPaymentSecrets([
        { type: 'htlcPayment', data: { meta: setWithExpando } },
      ] as unknown as EntityTx[]),
    ).toThrow('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
  });

  test('rejects inherited secret field via custom prototype in htlcPayment', () => {
    const proto = { secret: `0x${'33'.repeat(32)}` };
    const payload = Object.create(proto);
    payload.amount = 10n;
    expect(() =>
      assertNoConsensusVisibleHtlcPaymentSecrets([
        { type: 'htlcPayment', data: payload },
      ] as unknown as EntityTx[]),
    ).toThrow('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
  });

  test('handles null/undefined data on entityCommand and propose wrappers without TypeError', () => {
    const txs = [
      { type: 'entityCommand', data: null },
      { type: 'propose', data: null },
      { type: 'propose', data: { action: { type: 'entity_transaction', data: null } } },
    ] as unknown as EntityTx[];
    expect(() => assertNoConsensusVisibleHtlcPaymentSecrets(txs)).not.toThrow();
  });
});
