import { describe, expect, test } from 'bun:test';
import {
  appendAccountMempoolTxs,
  assertAccountMempoolWithinLimit,
} from '../../../account/input/mempool';
import { LIMITS } from '../../../config/constants';
import type { AccountTx } from '../../../types/account';

const makeTx = (id: number): AccountTx => ({ type: 'test', id } as unknown as AccountTx);

describe('account mempool admission guards', () => {
  test('rejects non-object account and malformed pendingFrame.accountTxs that could spoof negative length', () => {
    expect(() =>
      assertAccountMempoolWithinLimit(null as never, 'test-null'),
    ).toThrow(/ACCOUNT_MEMPOOL_INVALID/);

    const fullMempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, i) => makeTx(i));
    const spoofedAccount = {
      mempool: [...fullMempool, makeTx(9999)],
      pendingFrame: { accountTxs: { length: -10_000 } },
    };
    expect(() =>
      assertAccountMempoolWithinLimit(spoofedAccount as never, 'test-neg-pending'),
    ).toThrow(/ACCOUNT_MEMPOOL_PENDING_INVALID/);
  });

  test('rejects non-array txs and custom Symbol.iterator spread bypass in appendAccountMempoolTxs', () => {
    const account = { mempool: [] as AccountTx[] };
    const overLimit = LIMITS.ACCOUNT_MEMPOOL_SIZE + 5;
    const spoofedIterable = {
      length: 1,
      *[Symbol.iterator]() {
        for (let i = 0; i < overLimit; i++) yield makeTx(i);
      },
    };
    expect(() =>
      appendAccountMempoolTxs(account as never, spoofedIterable as never, 'test-iterable'),
    ).toThrow(/ACCOUNT_MEMPOOL_TXS_INVALID/);
    expect(account.mempool.length).toBe(0);

    const poisonedArray = [makeTx(1)] as AccountTx[];
    Object.defineProperty(poisonedArray, Symbol.iterator, {
      value: function* () {
        for (let i = 0; i < overLimit; i++) yield makeTx(i);
      },
    });
    appendAccountMempoolTxs(account, poisonedArray, 'test-poisoned-iter');
    expect(account.mempool.length).toBe(1);
  });

  test('rejects sparse txs arrays and null/non-object tx entries without mutating mempool', () => {
    const account = { mempool: [makeTx(0)] as AccountTx[] };
    const sparse = new Array(2) as AccountTx[];
    sparse[0] = makeTx(1);
    expect(() => appendAccountMempoolTxs(account, sparse, 'test-sparse')).toThrow(
      /ACCOUNT_MEMPOOL_TXS_INVALID/,
    );
    expect(account.mempool.length).toBe(1);

    expect(() =>
      appendAccountMempoolTxs(account, [makeTx(1), null as unknown as AccountTx], 'test-null-tx'),
    ).toThrow(/ACCOUNT_MEMPOOL_TXS_INVALID/);
    expect(account.mempool.length).toBe(1);
  });

  test('preserves normal admission and limit enforcement for valid dense arrays', () => {
    const account = { mempool: [] as AccountTx[] };
    appendAccountMempoolTxs(account, [makeTx(1), makeTx(2)], 'test-ok');
    expect(account.mempool.length).toBe(2);
    expect(() => assertAccountMempoolWithinLimit(account, 'test-ok')).not.toThrow();
  });
});
