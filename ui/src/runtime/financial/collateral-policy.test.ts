import { afterAll, beforeEach, expect, test } from 'bun:test';
import { PersistentAccountStateMap, requirePersistentAccountStateMap } from '@xln/core/account/state/persistent-state-map';
import { checkAutoRebalance } from '@xln/core/account/tx/handlers/rebalance/request-collateral';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { CATALOG_TOKENS } from '@xln/core/jurisdiction/machine/config/default-tokens';
import { asTokenId } from '@xln/core/protocol/units';
import { getOpenAccountRebalancePolicyData } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { parseAmount } from '../format';
import { useApp } from '../store';
import { makeAccount } from '../../../../core/__tests__/helpers/cross-j';
import {
  automaticCollateralNote,
  automaticCollateralRange,
  automaticCollateralStarts,
  collateralPolicyInputs,
  expectedHubFee,
} from './collateral-policy';

const policy = { softLimitUsd: 500, hardLimitUsd: 10_000, maxFeeUsd: 15 };
const network = CATALOG_TOKENS.map(({ symbol, name, decimals }, index) => ({ tokenId: asTokenId(index + 1), symbol, name, decimals }));

const { tokenCatalog } = useApp.getState();
beforeEach(() => useApp.setState({ tokenCatalog: network }));
afterAll(() => useApp.setState({ tokenCatalog }));

test('shares of a company have no dollar limits, although their number is the one of TRX elsewhere', () => {
  const share = { tokenId: asTokenId(4), symbol: 'CONTROL-2', name: 'Control of company 2', decimals: asTokenDecimals(18) };
  expect(collateralPolicyInputs(policy, share.tokenId, share.decimals).soft).not.toBe('');
  useApp.setState({ tokenCatalog: [...network.filter(token => token.tokenId !== share.tokenId), share] });
  expect(collateralPolicyInputs(policy, share.tokenId, share.decimals)).toEqual({ soft: '', hard: '', fee: '' });
});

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

test('a form names the debts for which the wallet really asks for collateral by itself', () => {
  const user = `0x${'11'.repeat(32)}`;
  const hub = `0x${'ff'.repeat(32)}`;
  const fee = expectedHubFee(asTokenId(1));
  type Limits = Parameters<typeof automaticCollateralRange>[1];
  const usual: Limits = { softLimit: 500_000_000n, maxFee: 15_000_000n, maxFeeBps: 50 };
  const asks = (debt: bigint, limits: Limits): boolean => {
    const account = makeAccount(user, hub);
    const delta = account.state.deltas.get(1);
    if (!delta) throw new Error('TEST_DELTA_MISSING');
    account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas')
      .updated(1, { ...delta, offdelta: debt });
    account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [1, { right: { policyVersion: 1, ...fee, updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1 } }],
    ]);
    account.shadow.rebalance.policy = requirePersistentAccountStateMap(account.shadow.rebalance.policy, 'rebalanceShadowPolicy')
      .updated(1, { r2cRequestSoftLimit: limits.softLimit, hardLimit: limits.softLimit + 1n, maxAcceptableFee: limits.maxFee });
    return checkAutoRebalance(account, user, hub, 1_000, limits.maxFeeBps).length === 1;
  };
  expect(automaticCollateralRange(fee, usual)).toEqual({ from: 500_000_000n, to: 149_000_009_999n });
  expect([499_999_999n, 500_000_000n, 149_000_009_999n, 149_000_010_000n].map(debt => asks(debt, usual))).toEqual([false, true, true, false]);

  // Ten cents are more than 0.5% of ten dollars, so a lower limit does not make the wallet ask earlier.
  const low = { ...usual, softLimit: 10_000_000n };
  expect(automaticCollateralRange(fee, low)?.from).toBe(20_408_164n);
  expect([20_398_164n, 20_408_164n].map(debt => asks(debt, low))).toEqual([false, true]);
  const show = (amount: bigint) => `$${amount / 1_000_000n}`;
  expect(automaticCollateralNote(fee, low, show)).toContain('between $20 and $149000 in one asset. For less than $20');

  for (const never of [{ ...usual, maxFeeBps: 1 }, { ...usual, maxFee: 99_999n }]) {
    expect(automaticCollateralRange(fee, never)).toBeNull();
    expect(automaticCollateralNote(fee, never, show)).toContain('never asks by itself');
    expect([500_000_000n, 10_000_000_000n, 1_000_000_000_000n].some(debt => asks(debt, never))).toBe(false);
  }
  const usdc = { symbol: 'USDC', decimals: asTokenDecimals(6), fee, softLimit: 10_000_000n, maxFee: 15_000_000n };
  expect(automaticCollateralStarts([usdc, { ...usdc, symbol: 'USDT', maxFee: 0n }], 50))
    .toBe('Your wallet asks for collateral by itself once they owe you 20.41 USDC (up to 149,000.01 USDC). It never asks for USDT, because their fee is always above this limit.');
});
