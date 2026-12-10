import { describe, expect, test } from 'bun:test';

import {
  AccountTxAdmissionError,
  accountTxAdmissionError,
  assertAccountTxsAdmissible,
  policyVersionOutOfRangeError,
} from '../../../account/tx/admission-policy';
import type { AccountTx } from '../../../types/account';

describe('account tx admission-policy runtime guards', () => {
  test('returns typed AccountTxAdmissionError for null tx.data and Symbol fields without raw TypeError', () => {
    const nullPolicy = { type: 'rebalance_policy', data: null } as unknown as AccountTx;
    const err1 = policyVersionOutOfRangeError(nullPolicy);
    expect(err1).toBeInstanceOf(AccountTxAdmissionError);
    expect(err1?.code).toBe('ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE');

    const symPolicy = { type: 'rebalance_policy', data: { policyVersion: Symbol('bad') } } as unknown as AccountTx;
    const err2 = policyVersionOutOfRangeError(symPolicy);
    expect(err2).toBeInstanceOf(AccountTxAdmissionError);
    expect(err2?.message).toContain('Symbol(bad)');

    const nullLimit = { type: 'set_credit_limit', data: null } as unknown as AccountTx;
    const err3 = accountTxAdmissionError(nullLimit);
    expect(err3).toBeInstanceOf(AccountTxAdmissionError);
    expect(err3?.code).toBe('ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE');

    const symLimit = { type: 'set_credit_limit', data: { tokenId: Symbol('tok') } } as unknown as AccountTx;
    const err4 = accountTxAdmissionError(symLimit);
    expect(err4).toBeInstanceOf(AccountTxAdmissionError);
    expect(err4?.message).toContain('Symbol(tok)');
  });

  test('rejects non-array and sparse batches in assertAccountTxsAdmissible', () => {
    expect(() => assertAccountTxsAdmissible(null as unknown as AccountTx[])).toThrow(
      'ACCOUNT_TX_ADMISSION_BATCH_INVALID',
    );
    // eslint-disable-next-line no-sparse-arrays
    expect(() => assertAccountTxsAdmissible([,] as unknown as AccountTx[])).toThrow(
      'ACCOUNT_TX_ADMISSION_BATCH_INVALID',
    );
  });
});
