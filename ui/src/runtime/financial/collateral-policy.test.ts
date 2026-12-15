import { expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { getOpenAccountRebalancePolicyData } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { parseAmount } from '../format';
import { collateralPolicyInputs } from './collateral-policy';

const policy = { softLimitUsd: 500, hardLimitUsd: 10_000, maxFeeUsd: 15 };

test('dollar limits become token units, so 15 dollars never signs a 15 WETH fee', () => {
  expect(collateralPolicyInputs(policy, asTokenId(1), asTokenDecimals(6))).toEqual({ soft: '500', hard: '10000', fee: '15' });
  const weth = collateralPolicyInputs(policy, asTokenId(2), asTokenDecimals(18));
  expect(weth).toEqual({ soft: '0.2', hard: '4', fee: '0.006' });
  // The manual form signs exactly what the automatic onboarding path signs for the same policy.
  expect(getOpenAccountRebalancePolicyData(asTokenId(2))).toEqual({
    r2cRequestSoftLimit: parseAmount(weth.soft, asTokenDecimals(18)),
    hardLimit: parseAmount(weth.hard, asTokenDecimals(18)),
    maxAcceptableFee: parseAmount(weth.fee, asTokenDecimals(18)),
  });
});

test('a token without a committed dollar rate starts empty instead of guessing one', () => {
  expect(collateralPolicyInputs(policy, asTokenId(77), asTokenDecimals(18))).toEqual({ soft: '', hard: '', fee: '' });
});
