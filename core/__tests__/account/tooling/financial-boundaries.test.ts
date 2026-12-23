import { expect, test } from 'bun:test';
import { formatTokenAmount, parseTokenAmount } from '../../../account/financial-utils';
import { parseRebalancePolicyUsd } from '../../../extensions/rebalance/usd';

test('missing balances cannot be displayed as zero', () => {
  for (const value of [null, undefined]) expect(() => formatTokenAmount(1, value)).toThrow('TOKEN_AMOUNT_MISSING');
  expect(formatTokenAmount(1, 0n)).toBe('0.0 USDC');
  expect(parseTokenAmount(1, '1.25')).toBe(1_250_000n);
});

test('only absent rebalance policy inherits defaults', () => {
  const policy = { r2cRequestSoftLimit: 1, hardLimit: 2, maxFee: 0 };
  expect(parseRebalancePolicyUsd(undefined)).toBeUndefined();
  expect(parseRebalancePolicyUsd(policy)).toEqual(policy);
  for (const value of [null, [], {}, { ...policy, maxFee: 'invalid' }, { ...policy, maxFee: -1 }, { ...policy, hardLimit: 0 }]) {
    expect(() => parseRebalancePolicyUsd(value)).toThrow('REBALANCE_POLICY_USD_INVALID');
  }
});
