import { describe, expect, test } from 'bun:test';
import { handleRebalancePolicy } from '../../../account/tx/handlers/rebalance/policy';
import { DEFAULT_TERM_NOTICE_SECONDS } from '../../../account/config/term-notice';

const makeMockAccount = () => {
  const deltas = new Map<number, object>([[1, { tokenId: 1 }]]);
  const policies = new Map<number, Record<string, unknown>>();
  return {
    policies,
    account: {
      deltas: {
        has: (id: number) => deltas.has(id),
      },
      rebalanceFeePolicies: {
        get: (id: number) => policies.get(id),
        put: (id: number, v: Record<string, unknown>) => {
          policies.set(id, v);
        },
      },
    } as never,
  };
};

const validTx = (overrides: Record<string, unknown> = {}) =>
  ({
    type: 'rebalance_policy',
    data: {
      tokenId: 1,
      policyVersion: 1,
      baseFee: 100n,
      liquidityFeeBps: 50n,
      gasFee: 10n,
      ...overrides,
    },
  }) as never;

describe('handleRebalancePolicy runtime validation guards', () => {
  test('publishes valid policy with omitted noticePeriodSeconds defaulting to DEFAULT_TERM_NOTICE_SECONDS', () => {
    const { account, policies } = makeMockAccount();
    const res = handleRebalancePolicy(account, validTx(), true, 1_700_000_000);
    expect(res.ok).toBe(true);
    const saved = policies.get(1)?.left as { noticePeriodSeconds: number } | undefined;
    expect(saved?.noticePeriodSeconds).toBe(DEFAULT_TERM_NOTICE_SECONDS);
  });

  test('rejects explicit null noticePeriodSeconds instead of silently defaulting', () => {
    const { account, policies } = makeMockAccount();
    const res = handleRebalancePolicy(
      account,
      validTx({ noticePeriodSeconds: null }),
      true,
      1_700_000_000,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.rejection.kind).toBe('validation');
      expect(res.rejection.message).toContain('invalid notice period');
    }
    expect(policies.size).toBe(0);
  });

  test('rejects non-boolean byLeft and invalid tx/tx.data without throwing', () => {
    const { account, policies } = makeMockAccount();
    for (const badByLeft of ['false', 1, 0, null, undefined, Symbol('side'), Object.create(null)]) {
      const res = handleRebalancePolicy(account, validTx(), badByLeft as boolean, 1_700_000_000);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    for (const badTx of [null, undefined, {}, { type: 'rebalance_policy', data: null }, { type: 'rebalance_policy', data: [] }]) {
      const res = handleRebalancePolicy(account, badTx as never, true, 1_700_000_000);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    expect(policies.size).toBe(0);
  });

  test('returns validation rejection instead of raw TypeError on Symbol/null-proto tokenId, policyVersion, and committedTimestamp', () => {
    const { account, policies } = makeMockAccount();
    for (const bad of [Symbol('x'), Object.create(null)]) {
      const r1 = handleRebalancePolicy(account, validTx({ tokenId: bad }), true, 1_700_000_000);
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.rejection.kind).toBe('validation');

      const r2 = handleRebalancePolicy(account, validTx({ policyVersion: bad }), true, 1_700_000_000);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.rejection.kind).toBe('validation');

      const r3 = handleRebalancePolicy(account, validTx(), true, bad as number);
      expect(r3.ok).toBe(false);
      if (!r3.ok) expect(r3.rejection.kind).toBe('validation');
    }
    expect(policies.size).toBe(0);
  });
});
