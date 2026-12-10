import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateExternalWalletState } from '../../entity/auth/external-wallet-validation';
import {
  FinancialDataCorruptionError,
  TypeSafetyViolationError,
} from '../../protocol/boundary/validation-primitives';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';

const makeValidWallet = () => ({
  balances: new Map([
    ['0xowner', new Map([['0xtoken', { tokenAddress: '0xtoken', balance: 100n, jHeight: 12 }]])],
  ]),
  allowances: new Map([
    [
      '0xowner',
      new Map([['0xtoken:0xspender', { tokenAddress: '0xtoken', spender: '0xspender', allowance: 50n, jHeight: 12 }]]),
    ],
  ]),
});

describe('external-wallet-validation hardening', () => {
  it('accepts undefined and valid external wallet state including uint256 boundary', () => {
    assert.doesNotThrow(() => validateExternalWalletState(undefined, 'entity'));
    const wallet = makeValidWallet();
    wallet.balances.get('0xowner')!.get('0xtoken')!.balance = UINT256_MAX;
    wallet.allowances.get('0xowner')!.get('0xtoken:0xspender')!.allowance = 0n;
    assert.doesNotThrow(() => validateExternalWalletState(wallet, 'entity'));
  });

  it('rejects negative and >UINT256_MAX balances and allowances', () => {
    const negBal = makeValidWallet();
    negBal.balances.get('0xowner')!.get('0xtoken')!.balance = -1n;
    assert.throws(() => validateExternalWalletState(negBal, 'entity'), FinancialDataCorruptionError);

    const overflowBal = makeValidWallet();
    overflowBal.balances.get('0xowner')!.get('0xtoken')!.balance = UINT256_MAX + 1n;
    assert.throws(() => validateExternalWalletState(overflowBal, 'entity'), FinancialDataCorruptionError);

    const negAllow = makeValidWallet();
    negAllow.allowances.get('0xowner')!.get('0xtoken:0xspender')!.allowance = -1n;
    assert.throws(() => validateExternalWalletState(negAllow, 'entity'), FinancialDataCorruptionError);

    const overflowAllow = makeValidWallet();
    overflowAllow.allowances.get('0xowner')!.get('0xtoken:0xspender')!.allowance = UINT256_MAX + 1n;
    assert.throws(() => validateExternalWalletState(overflowAllow, 'entity'), FinancialDataCorruptionError);
  });

  it('rejects negative, fractional, unsafe integer, and non-finite jHeight values', () => {
    for (const badHeight of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const w1 = makeValidWallet();
      w1.balances.get('0xowner')!.get('0xtoken')!.jHeight = badHeight;
      assert.throws(() => validateExternalWalletState(w1, 'entity'), FinancialDataCorruptionError);

      const w2 = makeValidWallet();
      w2.allowances.get('0xowner')!.get('0xtoken:0xspender')!.jHeight = badHeight;
      assert.throws(() => validateExternalWalletState(w2, 'entity'), FinancialDataCorruptionError);
    }
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const w1 = makeValidWallet();
      w1.balances.get('0xowner')!.get('0xtoken')!.jHeight = nonFinite;
      assert.throws(() => validateExternalWalletState(w1, 'entity'), TypeSafetyViolationError);

      const w2 = makeValidWallet();
      w2.allowances.get('0xowner')!.get('0xtoken:0xspender')!.jHeight = nonFinite;
      assert.throws(() => validateExternalWalletState(w2, 'entity'), TypeSafetyViolationError);
    }
  });

  it('rejects prototype-inherited wallet fields and record properties', () => {
    const inheritedWallet = Object.create(makeValidWallet());
    assert.throws(() => validateExternalWalletState(inheritedWallet, 'entity'), TypeSafetyViolationError);

    const inheritedBalRecord = Object.create({ tokenAddress: '0xtoken', balance: 10n, jHeight: 1 });
    const w1 = makeValidWallet();
    w1.balances.get('0xowner')!.set('0xtoken', inheritedBalRecord);
    assert.throws(() => validateExternalWalletState(w1, 'entity'), FinancialDataCorruptionError);

    const inheritedAllowRecord = Object.create({
      tokenAddress: '0xtoken',
      spender: '0xspender',
      allowance: 10n,
      jHeight: 1,
    });
    const w2 = makeValidWallet();
    w2.allowances.get('0xowner')!.set('0xtoken:0xspender', inheritedAllowRecord);
    assert.throws(() => validateExternalWalletState(w2, 'entity'), FinancialDataCorruptionError);
  });

  it('rejects empty/blank keys, addresses, and Symbol/null-proto keys cleanly', () => {
    const blankOwner = {
      balances: new Map([['   ', new Map()]]),
      allowances: new Map(),
    };
    assert.throws(() => validateExternalWalletState(blankOwner, 'entity'), FinancialDataCorruptionError);

    const symbolOwner = {
      balances: new Map([[Symbol('owner') as unknown as string, new Map()]]),
      allowances: new Map(),
    };
    assert.throws(() => validateExternalWalletState(symbolOwner, 'entity'), FinancialDataCorruptionError);

    const blankAddr = makeValidWallet();
    blankAddr.balances.get('0xowner')!.get('0xtoken')!.tokenAddress = '   ';
    assert.throws(() => validateExternalWalletState(blankAddr, 'entity'), FinancialDataCorruptionError);

    const blankSpender = makeValidWallet();
    blankSpender.allowances.get('0xowner')!.get('0xtoken:0xspender')!.spender = '';
    assert.throws(() => validateExternalWalletState(blankSpender, 'entity'), FinancialDataCorruptionError);
  });
});
