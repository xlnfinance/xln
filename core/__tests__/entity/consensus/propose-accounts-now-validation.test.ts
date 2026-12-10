import { describe, expect, test } from 'bun:test';

import { assertProposeAccountsNowMatchesState } from '../../../entity/consensus/account/propose-accounts-now-validation';
import type { EntityState } from '../../../entity/types';
import type { ProposeAccountsNowTx } from '../../../entity/consensus/account/propose-accounts-now-validation';

const fakeState = {
  config: {
    validators: ['0x1111111111111111111111111111111111111111'],
    quorum: 1,
    shares: { '0x1111111111111111111111111111111111111111': 1n },
  },
  height: 1,
  frameNumber: 1,
} as unknown as EntityState;

const makeTx = (data: unknown): ProposeAccountsNowTx =>
  ({ type: 'proposeAccountsNow', data } as unknown as ProposeAccountsNowTx);

describe('assertProposeAccountsNowMatchesState hardening', () => {
  test('accepts valid canonical payload', () => {
    const tx = makeTx({
      version: 1,
      proposerSignerId: '0x1111111111111111111111111111111111111111',
      counterparties: ['0xaaaa', '0xbbbb'],
    });
    expect(() => assertProposeAccountsNowMatchesState(fakeState, tx)).not.toThrow();
  });

  test('rejects null/malformed tx.data and non-string proposerSignerId without TypeError', () => {
    expect(() => assertProposeAccountsNowMatchesState(fakeState, makeTx(null))).toThrow(
      'PROPOSE_ACCOUNTS_NOW_INVALID_PAYLOAD:data',
    );
    for (const badSigner of [null, undefined, 123, { toString: () => '0x1111111111111111111111111111111111111111' }]) {
      const tx = makeTx({ version: 1, proposerSignerId: badSigner, counterparties: ['0xaaaa'] });
      expect(() => assertProposeAccountsNowMatchesState(fakeState, tx)).toThrow(
        'PROPOSE_ACCOUNTS_NOW_PROPOSER_MISMATCH',
      );
    }
  });

  test('rejects whitespace-only and untrimmed counterparty IDs', () => {
    for (const bad of ['   ', ' 0xaaaa', '0xaaaa ']) {
      const tx = makeTx({
        version: 1,
        proposerSignerId: '0x1111111111111111111111111111111111111111',
        counterparties: [bad],
      });
      expect(() => assertProposeAccountsNowMatchesState(fakeState, tx)).toThrow(
        'PROPOSE_ACCOUNTS_NOW_COUNTERPARTY_INVALID',
      );
    }
  });

  test('rejects sparse arrays and Symbol/null-proto counterparties without TypeError', () => {
    const sparse = new Array(2);
    sparse[0] = '0xaaaa';
    const txSparse = makeTx({
      version: 1,
      proposerSignerId: '0x1111111111111111111111111111111111111111',
      counterparties: sparse,
    });
    expect(() => assertProposeAccountsNowMatchesState(fakeState, txSparse)).toThrow(
      'PROPOSE_ACCOUNTS_NOW_COUNTERPARTY_INVALID:hole:1',
    );

    for (const bad of [Symbol('cp'), Object.create(null)]) {
      const txBad = makeTx({
        version: 1,
        proposerSignerId: '0x1111111111111111111111111111111111111111',
        counterparties: [bad],
      });
      expect(() => assertProposeAccountsNowMatchesState(fakeState, txBad)).toThrow(
        'PROPOSE_ACCOUNTS_NOW_COUNTERPARTY_INVALID',
      );
    }
  });
});
