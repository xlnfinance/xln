import { afterAll, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { deriveDelta } from '@xln/core/account/utils';
import { evaluateAccountCreditorPolicy } from '@xln/core/account/credit-policy';
import type { AccountView, WalletView } from '../../runtime/views';

const ME = `0x${'11'.repeat(32)}`;
const HUB = `0x${'22'.repeat(32)}`;
const depositoryAddress = `0x${'dd'.repeat(20)}`;
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;
const delta = (tokenId: number, collateral: bigint, mine: bigint, limit: bigint, theirHold = 0n) => ({
  tokenId, collateral, ondelta: collateral, offdelta: mine - collateral, leftCreditLimit: 0n, rightCreditLimit: limit,
  leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: theirHold,
});
const catalog = [
  { tokenId: 1, symbol: 'USDC', name: 'USD Coin', decimals: 6 }, { tokenId: 2, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
  { tokenId: 9, symbol: 'CONTROL-7', name: 'Control shares', decimals: 0 },
];
type StoreState = ReturnType<(typeof import('../../runtime/store'))['useApp']['getState']>;

const prepare = async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { useApp } = await import('../../runtime/store');
  const state = { tokenCatalog: catalog, externalWallet: { depository: depositoryAddress, chainId: 31337, catalog, rows: [] } } as unknown as Partial<StoreState>;
  Object.assign(useApp.getInitialState(), state);
  useApp.setState(state);
};
afterAll(async () => {
  const { useApp } = await import('../../runtime/store');
  Object.assign(useApp.getInitialState(), { externalWallet: null, tokenCatalog: [] });
  useApp.setState({ externalWallet: null, tokenCatalog: [] });
});

/** The row on screen for one Account, with the limit as the Runtime itself evaluates it. */
const usage = async (deltas: Array<ReturnType<typeof delta>>) => {
  await prepare();
  const { CreditUsage } = await import('./CreditPolicy');
  const { accountSafety } = await import('../../runtime/financial/sovereignty');
  const domain = { chainId: 31337, depositoryAddress };
  const doc = { state: { requestedRebalance: new Map(), requestedRebalanceFeeState: new Map(), leftEntity: ME, rightEntity: HUB, domain, deltas: new Map(deltas.map(row => [row.tokenId, row])) } };
  const entity = {
    entityId: ME, timestamp: 1_000, accounts: new Map([[HUB, doc]]),
    accountCreditPolicies: { [HUB]: { usdCreditLimitMinor: usdc(10_000).toString(), updatedAt: 1 } },
    config: { jurisdiction: { usdReferenceTokens: [
      { asset: 'USDC', tokenId: 1, address: `0x${'a1'.repeat(20)}` }, { asset: 'WETH', tokenId: 2, address: `0x${'a2'.repeat(20)}` },
    ] } },
  };
  const policy = evaluateAccountCreditorPolicy(entity as unknown as Parameters<typeof evaluateAccountCreditorPolicy>[0], HUB);
  const account = {
    counterpartyId: HUB, label: 'H1', isHub: true, isLeft: true, doc,
    tokens: deltas.map(row => ({ tokenId: row.tokenId, delta: row, derived: deriveDelta(row as never, true), signed: row.ondelta + row.offdelta })), // DELTA_MATH_ALLOWED: test fixture signed position
  } as unknown as AccountView;
  const text = renderToStaticMarkup(<CreditUsage policy={policy} account={account} />).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return { text, unsecured: accountSafety(account).riskUsd, account };
};

test('the used part of the limit has a name and counts every token, as "Unsecured" below it does', async () => {
  const { text, unsecured } = await usage([delta(1, usdc(40), usdc(140), usdc(10_000)), delta(2, 0n, 45n * 10n ** 15n, 4n * 10n ** 18n)]);
  expect(unsecured).toBe(212.5);
  expect(text).toBe('Used of what H1 may owe you $212.50 / $10,000');
});

test('where the limit counts other money than "Unsecured", the row says which', async () => {
  // The hub has 30 USDC on their way here, and nobody has a price for shares.
  const { text, unsecured } = await usage([delta(1, 0n, usdc(100), usdc(10_000), usdc(30)), delta(9, 0n, 7n, 100n)]);
  expect(unsecured).toBe(100);
  expect(text).toBe('Used of what H1 may owe you $130 / $10,000 Savings, loans and money on its way to you count here too. Without CONTROL-7: this limit has no price for it.');
});

test('an opened token names the unit of its figures', async () => {
  await prepare();
  const { TokenSection } = await import('../account/TokenSection');
  const row = delta(1, usdc(150), usdc(250), usdc(10_000));
  const token = { tokenId: 1, delta: row, derived: deriveDelta(row as never, true), signed: usdc(250) };
  expect(renderToStaticMarkup(<TokenSection token={token as never} expanded />)).toContain('In USDC');
  const { VisualValue } = await import('../value/VisualValue');
  const { cappedPosition } = await import('./position');
  const native = { position: cappedPosition(token as never, false, null), format: String, unit: 'USDC' };
  expect(renderToStaticMarkup(<VisualValue name="USDC" value="$250.00" position={null} native={native} open />)).toContain('In USDC');
});

test('the opened figures of a token say every digit, so that nobody reads more than can be sent', async () => {
  const { account } = await usage([delta(1, 0n, 4_999_995n, usdc(10_000))]);
  const { AccountRuler } = await import('./AccountRuler');
  const wallet = { entityId: ME, accounts: [account] } as unknown as WalletView;
  const html = renderToStaticMarkup(<AccountRuler wallet={wallet} account={account} active={account.tokens} empty={[]} />);
  expect(html).toContain('Can send 4.999995.');
  expect(html).toContain('5.00 USDC');
});
