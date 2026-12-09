import { describe, expect, test } from 'bun:test';
import { parseRebalancePolicyUsd } from '../../../extensions/rebalance/usd';

describe('parseRebalancePolicyUsd', () => {
  test('accepts valid policy and undefined', () => {
    expect(parseRebalancePolicyUsd(undefined)).toBeUndefined();
    expect(parseRebalancePolicyUsd({ r2cRequestSoftLimit: 100, hardLimit: 500, maxFee: 5 })).toEqual({
      r2cRequestSoftLimit: 100,
      hardLimit: 500,
      maxFee: 5,
    });
  });

  test('rejects unknown or typoed keys', () => {
    expect(() =>
      parseRebalancePolicyUsd({ r2cRequestSoftLimit: 100, hardLimit: 500, maxFee: 5, maxFeeUsd: 10 }),
    ).toThrow(/REBALANCE_POLICY_USD_INVALID:unknown_key:maxFeeUsd/);
  });

  test('rejects invalid limits and non-object inputs', () => {
    expect(() => parseRebalancePolicyUsd({ r2cRequestSoftLimit: 0, hardLimit: 500, maxFee: 5 })).toThrow(
      /REBALANCE_POLICY_USD_INVALID:limits/,
    );
    expect(() => parseRebalancePolicyUsd([])).toThrow(/REBALANCE_POLICY_USD_INVALID/);
  });
});
