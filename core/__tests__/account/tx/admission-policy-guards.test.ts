import { describe, expect, test } from 'bun:test';
import { accountTxAdmissionError, AccountTxAdmissionError } from '../../../account/tx/admission-policy';

describe('accountTxAdmissionError malformed tx.data guards', () => {
  test('returns typed AccountTxAdmissionError when rebalance_policy lacks data', () => {
    const err = accountTxAdmissionError({ type: 'rebalance_policy', data: undefined } as any);
    expect(err).toBeInstanceOf(AccountTxAdmissionError);
    expect(err?.code).toBe('ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE');
  });

  test('returns typed AccountTxAdmissionError when set_credit_limit lacks data', () => {
    const err = accountTxAdmissionError({ type: 'set_credit_limit', data: null } as any);
    expect(err).toBeInstanceOf(AccountTxAdmissionError);
    expect(err?.code).toBe('ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE');
  });
});
