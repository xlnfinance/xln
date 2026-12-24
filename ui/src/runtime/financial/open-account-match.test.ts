import { expect, test } from 'bun:test';
import type { EntityTx } from '@xln/core/node/api/public/runtime-module';
import { entityTxOpensAccount } from './open-account-match';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { signableAmount } from '../format';
import { hubOpeningTxs } from '../hosted';
import { collateralPolicyAmounts } from './collateral-policy';
import { buildVerifiedHubOpeningTxs, openingAssetScope, resolveOpeningUsdCreditLimitMinor } from './hub-opening';
import { DEFAULT_ACCOUNT_TOKEN_IDS } from '@xln/core/account/config/defaults';
import { defaultAccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import { DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR } from '@xln/core/account/credit-policy/types';

const hub = `0x${'ab'.repeat(32)}`;
const other = `0x${'cd'.repeat(32)}`;
const open = (target: string) => ({
  type: 'openAccount',
  data: { targetEntityId: target, creditAmount: 0n, tokenId: 1 },
}) as unknown as EntityTx;
const command = (txs: EntityTx[]) => ({ type: 'entityCommand', data: { txs } }) as unknown as EntityTx;
const proposal = (txs: EntityTx[]) =>
  ({ type: 'propose', data: { proposer: 'p', action: { type: 'entity_transaction', data: { txs } } } }) as unknown as EntityTx;

// Admission wraps a user's openAccount into a signed entityCommand (and a
// multi-signer board into a collective proposal) before it reaches the Entity
// mempool, proposal or locked frame; the pending check must see through both.
test('an openAccount is found bare, inside an entityCommand and inside a collective proposal', () => {
  expect(entityTxOpensAccount(open(hub.toUpperCase().replace('0X', '0x')), hub)).toBe(true);
  expect(entityTxOpensAccount(command([open(hub)]), hub)).toBe(true);
  expect(entityTxOpensAccount(proposal([command([open(hub)])]), hub)).toBe(true);
  expect(entityTxOpensAccount(command([open(other)]), hub)).toBe(false);
  expect(entityTxOpensAccount({ type: 'propose', data: { proposer: 'p', action: { type: 'collective_message', data: { message: 'x' } } } } as unknown as EntityTx, hub)).toBe(false);
});

test('first-account guard sees a pending open to any hub, while pair checks still match the target', () => {
  const pending = proposal([command([open(other)])]);
  expect(entityTxOpensAccount(pending)).toBe(true);
  expect(entityTxOpensAccount(pending, hub)).toBe(false);
  expect(entityTxOpensAccount(proposal([command([])]))).toBe(false);
});

test('RC4: custom sub-cent opening credit never silently upgrades to $50,000 USD ceiling', () => {
  expect(resolveOpeningUsdCreditLimitMinor({
    useDefaults: true,
    creditAmount: 50_000_000_000n,
    decimals: 6,
    usdMicrosPerUnit: 1_000_000n,
  })).toBe(DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR);
  expect(resolveOpeningUsdCreditLimitMinor({
    useDefaults: false,
    creditAmount: 1n,
    decimals: 18,
    usdMicrosPerUnit: 2_000_000_000n,
  })).toBe(1n);
  expect(resolveOpeningUsdCreditLimitMinor({
    useDefaults: false,
    creditAmount: 0n,
    decimals: 6,
    usdMicrosPerUnit: 1_000_000n,
  })).toBe(0n);
  expect(resolveOpeningUsdCreditLimitMinor({
    useDefaults: false,
    creditAmount: 100n,
    decimals: 18,
    usdMicrosPerUnit: null,
  })).toBeNull();
});

test.each([
  ['50000', true, true, true],
  ['50000.00', true, true, true],
  ['50000.00', false, true, false],
  ['49999.99', true, false, false],
  ['50000.0000001', true, false, false],
] as const)('opening credit %s, multi-asset selected=%s', (text, selected, eligible, expected) => {
  const amount = signableAmount(text, { decimals: asTokenDecimals(6), verified: true });
  const scope = openingAssetScope(amount, 50_000_000_000n, selected);
  expect(scope).toEqual({ eligible, useDefaults: expected });
  if (amount === null) return;
  const txs = buildVerifiedHubOpeningTxs({
    hubEntityId: hub,
    primaryTokenId: asTokenId(1),
    primaryCreditAmount: amount,
    extendMultiAssetDefaults: scope.useDefaults,
    otherAssetLimits: null,
    disputeConfig: { leftResponseSeconds: 3600, rightResponseSeconds: 86400 },
  });
  expect(txs.some(tx => tx.type === 'extendCredit')).toBe(expected);
  // Automatic collateral is on unless the caller turns it off.
  expect(txs.at(-1)).toMatchObject({ type: 'setAccountCreditPolicy', data: { maxRebalanceFeeBps: 50 } });
});

test('an Account opened by hand signs the saved limits for every main currency, as the setup of a wallet does', () => {
  const collateral = { mode: 'autopilot', softLimitUsd: 900, hardLimitUsd: 9_000, maxFeeUsd: 20 } as const;
  const primary = asTokenId(1);
  const byHand = buildVerifiedHubOpeningTxs({
    hubEntityId: hub,
    primaryTokenId: primary,
    primaryCreditAmount: 50_000_000_000n,
    extendMultiAssetDefaults: true,
    disputeConfig: defaultAccountDisputeConfig(),
    rebalancePolicy: collateralPolicyAmounts(collateral, primary),
    otherAssetLimits: collateral,
  });
  const others = DEFAULT_ACCOUNT_TOKEN_IDS.filter(id => id !== primary);
  expect(others.length).toBeGreaterThan(0);
  expect(byHand.filter(tx => tx.type === 'setRebalancePolicy')).toEqual(others.map(tokenId => ({
    type: 'setRebalancePolicy',
    data: { counterpartyEntityId: hub, tokenId, ...collateralPolicyAmounts(collateral, asTokenId(tokenId)) },
  })));
  const atSetup = hubOpeningTxs(
    { collateral } as Parameters<typeof hubOpeningTxs>[0],
    { entityId: hub, operator: true } as Parameters<typeof hubOpeningTxs>[1],
    { kind: 'anchored', tokenId: primary, decimals: 6, usdMicros: 1_000_000n } as unknown as Parameters<typeof hubOpeningTxs>[2],
  );
  expect(atSetup.map(tx => tx.type)).toEqual(byHand.map(tx => tx.type));
  expect(atSetup.filter(tx => tx.type === 'setRebalancePolicy')).toEqual(byHand.filter(tx => tx.type === 'setRebalancePolicy'));
});
