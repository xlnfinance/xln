import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateExternalWalletState } from '../../entity/auth/external-wallet-validation';
import { FinancialDataCorruptionError } from '../../protocol/boundary/validation-primitives';

const validState = () => ({
  balances: new Map([
    ['0xowner', new Map([['0xtoken', { tokenAddress: '0xtoken', balance: 100n, jHeight: 10 }]])],
  ]),
  allowances: new Map([
    ['0xowner', new Map([['0xtoken:0xspender', { tokenAddress: '0xtoken', spender: '0xspender', allowance: 50n, jHeight: 10 }]])],
  ]),
});

describe('external-wallet-validation security guards', () => {
  it('accepts valid external wallet state', () => {
    validateExternalWalletState(validState(), 'entity');
  });

  it('rejects negative balance and negative allowance', () => {
    const s1 = validState();
    s1.balances.get('0xowner')!.get('0xtoken')!.balance = -1n;
    assert.throws(() => validateExternalWalletState(s1, 'entity'), FinancialDataCorruptionError);

    const s2 = validState();
    s2.allowances.get('0xowner')!.get('0xtoken:0xspender')!.allowance = -5n;
    assert.throws(() => validateExternalWalletState(s2, 'entity'), FinancialDataCorruptionError);
  });

  it('rejects negative or fractional jHeight', () => {
    const s1 = validState();
    s1.balances.get('0xowner')!.get('0xtoken')!.jHeight = -1;
    assert.throws(() => validateExternalWalletState(s1, 'entity'), FinancialDataCorruptionError);

    const s2 = validState();
    s2.allowances.get('0xowner')!.get('0xtoken:0xspender')!.jHeight = 1.5;
    assert.throws(() => validateExternalWalletState(s2, 'entity'), FinancialDataCorruptionError);
  });

  it('rejects blank owner, tokenKey, tokenAddress, or spender', () => {
    const s1 = { balances: new Map([['   ', new Map()]]), allowances: new Map() };
    assert.throws(() => validateExternalWalletState(s1, 'entity'), FinancialDataCorruptionError);

    const s2 = validState();
    s2.allowances.get('0xowner')!.get('0xtoken:0xspender')!.spender = '   ';
    assert.throws(() => validateExternalWalletState(s2, 'entity'), FinancialDataCorruptionError);
  });
});
