import { describe, expect, test } from 'bun:test';
import {
  encodeRebalancePolicyMemo,
  normalizeRebalanceMatchingStrategy,
  type RebalancePolicySnapshot,
} from '../../../extensions/rebalance/policy';

const VALID_SNAPSHOT: RebalancePolicySnapshot = {
  policyVersion: 2,
  baseFee: 100n,
  liquidityFeeBps: 25n,
  gasFee: 500n,
};

describe('rebalance policy memo encoding guards', () => {
  test('rejects delimiter, control-char, blank, and non-string reason injection', () => {
    expect(() =>
      encodeRebalancePolicyMemo('ok;v=999;base=0;liq=0;gas=0', VALID_SNAPSHOT),
    ).toThrow(/REBALANCE_POLICY_REASON_INVALID/);
    expect(() => encodeRebalancePolicyMemo('a=b', VALID_SNAPSHOT)).toThrow(
      /REBALANCE_POLICY_REASON_INVALID/,
    );
    expect(() => encodeRebalancePolicyMemo('line1\nline2', VALID_SNAPSHOT)).toThrow(
      /REBALANCE_POLICY_REASON_INVALID/,
    );
    expect(() => encodeRebalancePolicyMemo('   ', VALID_SNAPSHOT)).toThrow(
      /REBALANCE_POLICY_REASON_INVALID/,
    );
    expect(() =>
      encodeRebalancePolicyMemo({ toString: () => 'ok' } as unknown as string, VALID_SNAPSHOT),
    ).toThrow(/REBALANCE_POLICY_REASON_INVALID/);
  });

  test('rejects invalid snapshot, non-integer/negative policyVersion, and negative/non-bigint fees', () => {
    expect(() =>
      encodeRebalancePolicyMemo('rebalance', null as unknown as RebalancePolicySnapshot),
    ).toThrow(/REBALANCE_POLICY_SNAPSHOT_INVALID/);

    expect(() =>
      encodeRebalancePolicyMemo('rebalance', { ...VALID_SNAPSHOT, policyVersion: -1 }),
    ).toThrow(/REBALANCE_POLICY_VERSION_INVALID/);
    expect(() =>
      encodeRebalancePolicyMemo('rebalance', { ...VALID_SNAPSHOT, policyVersion: Number.NaN }),
    ).toThrow(/REBALANCE_POLICY_VERSION_INVALID/);
    expect(() =>
      encodeRebalancePolicyMemo('rebalance', {
        ...VALID_SNAPSHOT,
        policyVersion: '1;base=0' as unknown as number,
      }),
    ).toThrow(/REBALANCE_POLICY_VERSION_INVALID/);

    expect(() =>
      encodeRebalancePolicyMemo('rebalance', { ...VALID_SNAPSHOT, baseFee: -1n }),
    ).toThrow(/REBALANCE_POLICY_FEE_INVALID/);
    expect(() =>
      encodeRebalancePolicyMemo('rebalance', {
        ...VALID_SNAPSHOT,
        liquidityFeeBps: { toString: () => '0;gas=0' } as unknown as bigint,
      }),
    ).toThrow(/REBALANCE_POLICY_FEE_INVALID/);
    expect(() =>
      encodeRebalancePolicyMemo('rebalance', {
        ...VALID_SNAPSHOT,
        gasFee: 10 as unknown as bigint,
      }),
    ).toThrow(/REBALANCE_POLICY_FEE_INVALID/);
  });

  test('encodes valid rebalance policy memos and normalizes matching strategies', () => {
    expect(encodeRebalancePolicyMemo('auto-rebalance', VALID_SNAPSHOT)).toBe(
      'rebalance-policy:reason=auto-rebalance;v=2;base=100;liq=25;gas=500',
    );
    expect(normalizeRebalanceMatchingStrategy('fee')).toBe('fee');
    expect(normalizeRebalanceMatchingStrategy('time')).toBe('time');
    expect(normalizeRebalanceMatchingStrategy('other')).toBe('amount');
  });
});
