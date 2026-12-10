import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleSetCreditLimit } from '../../account/tx/handlers/balance/set-credit-limit';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { TOKENS } from '../../config/constants';
import type { AccountDraftState } from '../../account/state/account-state-draft';
import type { AccountTx, Delta } from '../../types/account';

const makeAccount = (): AccountDraftState & { _backing: Map<number, Delta> } => {
  const backing = new Map<number, Delta>();
  return {
    _backing: backing,
    deltas: {
      get size() {
        return backing.size;
      },
      has: (k: number) => backing.has(k),
      get: (k: number) => backing.get(k),
      put: (k: number, v: Delta) => {
        backing.set(k, v);
      },
    },
  } as unknown as AccountDraftState & { _backing: Map<number, Delta> };
};

const makeTx = (data: unknown): Extract<AccountTx, { type: 'set_credit_limit' }> =>
  ({
    type: 'set_credit_limit',
    data,
  }) as Extract<AccountTx, { type: 'set_credit_limit' }>;

describe('handleSetCreditLimit hardening', () => {
  it('applies valid credit limits to the counterparty side for left and right proposers', () => {
    const account = makeAccount();
    const resRight = handleSetCreditLimit(account, makeTx({ tokenId: 1, amount: 500n }), true);
    assert.equal(resRight.ok, true);
    assert.equal(account._backing.get(1)?.rightCreditLimit, 500n);

    const resLeft = handleSetCreditLimit(account, makeTx({ tokenId: 1, amount: UINT256_MAX }), false);
    assert.equal(resLeft.ok, true);
    assert.equal(account._backing.get(1)?.leftCreditLimit, UINT256_MAX);
  });

  it('rejects non-bigint, negative, overflowing, and Symbol amounts without throwing', () => {
    const badAmounts: unknown[] = [undefined, null, NaN, 100, '100', Symbol('amt'), -1n, UINT256_MAX + 1n];
    for (const amount of badAmounts) {
      const account = makeAccount();
      const res = handleSetCreditLimit(account, makeTx({ tokenId: 1, amount }), true);
      assert.equal(res.ok, false);
      assert.equal(account._backing.size, 0);
    }
  });

  it('rejects non-boolean byLeft flags to prevent silent side inversion', () => {
    for (const badByLeft of [undefined, null, 0, 1, 'false', Symbol('side')]) {
      const account = makeAccount();
      const res = handleSetCreditLimit(
        account,
        makeTx({ tokenId: 1, amount: 10n }),
        badByLeft as unknown as boolean,
      );
      assert.equal(res.ok, false);
      assert.equal(account._backing.size, 0);
    }
  });

  it('rejects invalid, non-safe, out-of-range, and Symbol tokenIds', () => {
    const badTokenIds: unknown[] = [-1, 1.5, NaN, Infinity, TOKENS.MAX_TOKEN_ID + 1, '1', Symbol('tok')];
    for (const tokenId of badTokenIds) {
      const account = makeAccount();
      const res = handleSetCreditLimit(account, makeTx({ tokenId, amount: 10n }), true);
      assert.equal(res.ok, false);
      assert.equal(account._backing.size, 0);
    }
  });

  it('rejects malformed account/tx objects and prototype-inherited tokenId/amount', () => {
    const proto = { tokenId: 1, amount: 100n };
    const inheritedData = Object.create(proto);
    const account = makeAccount();
    assert.equal(handleSetCreditLimit(account, makeTx(inheritedData), true).ok, false);
    assert.equal(handleSetCreditLimit(account, null as unknown as Extract<AccountTx, { type: 'set_credit_limit' }>, true).ok, false);
    assert.equal(handleSetCreditLimit(null as unknown as AccountDraftState, makeTx({ tokenId: 1, amount: 10n }), true).ok, false);
    assert.equal(account._backing.size, 0);
  });
});
