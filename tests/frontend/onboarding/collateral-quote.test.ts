import { expect, test } from 'bun:test';
import {
  buildRequestCollateralTx,
  confirmedCollateralTx,
  counterpartyFeePolicy,
  type CollateralQuote,
} from '../../../frontend/src/lib/components/Entity/account/collateral-quote';

const selection = {
  runtimeId: 'wallet', entityId: '0x' + '11'.repeat(32), signerId: '0x' + 'aa'.repeat(20),
  counterpartyId: '0x' + '22'.repeat(32), frameHeight: 8, stack: 'stack:1:0x' + 'bb'.repeat(20),
  tokenId: 1, symbol: 'USDC', decimals: 6, amount: 100_000n,
};
const previous = {
  policyVersion: 2, baseFee: 100n, gasFee: 50n, liquidityFeeBps: 200n, updatedAt: 1_000, noticePeriodSeconds: 2,
};
const snapshot = { ...previous, baseFee: 200n, updatedAt: 2_000, policyVersion: 3, previous, effectiveAt: 34_000 };

test('both parties use the opposite signed fee schedule at the exact notice boundary', () => {
  for (const left of [true, false]) {
    const state = { rebalanceFeePolicies: new Map([[1, left ? { right: snapshot } : { left: snapshot }]]) };
    const read = (timestamp: number) => counterpartyFeePolicy({ state, currentFrame: { timestamp } }, left, 1);
    expect(read(33_999)?.policyVersion).toBe(2);
    expect(read(34_000)?.policyVersion).toBe(3);
    expect(counterpartyFeePolicy({ state, currentFrame: { timestamp: 2_000 } }, left, 1, 34_000)?.policyVersion).toBe(3);
  }
});

test('explicit manual approval above the automatic cap binds every quote field', () => {
  const reviewed: CollateralQuote = {
    ...selection, policyVersion: 2, baseFee: 100n, gasFee: 50n, liquidityFeeBps: 200n, fee: 2_150n, net: 97_850n,
  };
  expect(confirmedCollateralTx(reviewed, { ...reviewed })).toEqual({
    type: 'requestCollateral',
    data: { counterpartyEntityId: reviewed.counterpartyId, tokenId: 1, feeTokenId: 1, amount: 100_000n, feeAmount: 2_150n, policyVersion: 2 },
  });
  for (const field of Object.keys(reviewed) as Array<keyof CollateralQuote>) {
    const value = reviewed[field];
    const changed = typeof value === 'bigint' ? value + 1n : typeof value === 'number' ? value + 1 : value + '-changed';
    expect(() => confirmedCollateralTx(reviewed, { ...reviewed, [field]: changed })).toThrow('Request a new quote');
  }
  expect(() => buildRequestCollateralTx(reviewed.counterpartyId, 1, 0n, reviewed)).toThrow('Enter a positive amount');
  expect(() => buildRequestCollateralTx(reviewed.counterpartyId, 1, -1n, reviewed)).toThrow('Enter a positive amount');
});
