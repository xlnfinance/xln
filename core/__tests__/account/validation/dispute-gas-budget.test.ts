import { describe, expect, test } from 'bun:test';
import { disputeGasAdmissionError, disputeGasCharge } from '../../../account/validation/dispute-gas-budget';
import type { AccountTx } from '../../../types/account';

const directTx = { type: 'direct_payment' } as unknown as AccountTx;
const resolveTx = { type: 'htlc_resolve' } as unknown as AccountTx;

describe('disputeGasAdmissionError', () => {
  test('admits finite in-budget charge', () => {
    expect(disputeGasAdmissionError(undefined, disputeGasCharge(1, 0, 0), directTx)).toBeUndefined();
  });

  test('fails closed on NaN, negative, or Infinity after charge', () => {
    expect(disputeGasAdmissionError(undefined, Number.NaN, directTx)).toMatch(/^ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:/);
    expect(disputeGasAdmissionError(undefined, -1, directTx)).toMatch(/^ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:/);
    expect(disputeGasAdmissionError(undefined, Number.POSITIVE_INFINITY, directTx)).toMatch(
      /^ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:/,
    );
  });

  test('fails closed when resolving tx has non-finite before charge', () => {
    expect(disputeGasAdmissionError(Number.POSITIVE_INFINITY, 999_999_999, resolveTx)).toMatch(
      /^ACCOUNT_DISPUTE_GAS_BUDGET_EXCEEDED:/,
    );
  });
});
