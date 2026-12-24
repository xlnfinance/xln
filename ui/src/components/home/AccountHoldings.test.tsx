import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { deriveDelta } from '@xln/core/account/utils';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { AccountView, TokenTotals, WalletView } from '../../runtime/views';

const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;
const HUBS = [`0x${'a1'.repeat(32)}`, `0x${'b2'.repeat(32)}`];

const account = (index: number, tokenId: number, collateral: bigint, mine: bigint, lending: Array<[number, bigint]>, extra: object = {}): AccountView => {
  const delta = {
    tokenId: asTokenId(tokenId), collateral, ondelta: collateral, offdelta: mine - collateral, leftCreditLimit: usdc(500), rightCreditLimit: usdc(1_000),
    leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
  };
  return {
    counterpartyId: HUBS[index], label: `Hub ${index + 1}`, isHub: true, isLeft: true, dispute: 'none', disputed: false, settlement: 'none',
    tokens: [{ tokenId, delta, derived: deriveDelta(delta as never, true), signed: mine }],
    doc: { lendingBalances: new Map(lending) },
    ...extra,
  } as unknown as AccountView;
};
const accounts = [
  account(0, 1, usdc(40), usdc(140), [[1, usdc(25)]]),
  account(1, 1, 0n, -usdc(12), [[3, -usdc(100)]], { dispute: 'closed', disputed: true }),
];
const place = (tokenId: number, amount: bigint) => ({ tokenId, amount, pending: 0n, jurisdiction: 'Testnet' });
const total = (tokenId: number, active: boolean) => ({ tokenId, active, onchain: usdc(30), reserve: usdc(75), pending: 0n, secured: usdc(40), risk: usdc(100), receivable: usdc(140), owed: -usdc(12) }) as TokenTotals;
const wallet = {
  accounts, jurisdiction: 'Testnet', totals: [total(1, true)], reserves: [place(1, usdc(75)), place(3, 0n)], onchain: [place(1, usdc(30))],
  usd: { onchain: 30, reserve: 75, secured: 40, risk: 100, owed: 12, pending: 0 },
} as unknown as WalletView;

const prepare = async (places = { accounts: true, reserve: true, onchain: true }) => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { useApp } = await import('../../runtime/store');
  Object.assign(useApp.getInitialState(), { proMode: true, places, externalWallet: { native: 10n ** 16n, chainId: 1, rows: [], catalog: [] } });
  useApp.setState({ tokenCatalog: ([[1, 'USDC'], [3, 'USDT']] as const).map(([id, symbol]) => ({ tokenId: asTokenId(id), symbol, name: symbol, decimals: asTokenDecimals(6) })) });
};
const render = async (showZero: boolean, places?: { accounts: boolean; reserve: boolean; onchain: boolean }): Promise<string> => {
  await prepare(places);
  const { AccountHoldings } = await import('./AccountHoldings');
  return renderToStaticMarkup(<MemoryRouter><AccountHoldings wallet={wallet} showZero={showZero} onConnect={() => {}} /></MemoryRouter>);
};
const text = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

test('Pro lists each account first and its own tokens under it, then the reserve and the wallet of the network', async () => {
  const html = await render(false);
  const order = [`data-counterparty-id="${HUBS[0]}"`, 'token-row-USDC', `data-counterparty-id="${HUBS[1]}"`, 'token-row-USDC', 'token-row-USDT', 'home-open-account', 'data-testid="holdings-reserve"', 'data-testid="holdings-onchain"', 'data-testid="home-gas"'];
  let at = -1;
  for (const mark of order) {
    const next = html.indexOf(mark, at + 1);
    expect(next, mark).toBeGreaterThan(at);
    at = next;
  }
  const [first, second] = html.split(/(?=<button[^>]*data-testid="account-row")/).slice(1).map(text);
  for (const words of ['Hub 1', 'Payment hub · Testnet', '$165.00', '165.00', 'Savings 25.00 USDC', 'Collateral-backed 40.00 USDC', 'At risk 100.00 USDC', 'Can send now 640.00 USDC']) expect(first).toContain(words);
  for (const words of ['Hub 2', 'Closed after dispute', '−$112.00', 'You owe 12.00 USDC', 'Loan 100.00 USDT']) expect(second).toContain(words);
});

test('zero balances and the chosen places are respected, and an account never disappears', async () => {
  expect((await render(false)).split('holdings-reserve')[1]).not.toContain('token-row-USDT');
  expect((await render(true)).split('holdings-reserve')[1]).toContain('token-row-USDT');
  const none = await render(true, { accounts: false, reserve: false, onchain: false });
  expect(none.match(/data-testid="account-row"/g)).toHaveLength(2);
  for (const mark of ['token-row-', 'holdings-reserve', 'holdings-onchain', 'home-gas']) expect(none).not.toContain(mark);
});

test('the balance details keep the total of every token over all accounts', async () => {
  await prepare();
  const { BalanceDetails } = await import('./BalanceDetails');
  const html = renderToStaticMarkup(<BalanceDetails wallet={wallet} token={undefined} lending={new Map([[1, usdc(25)]])} totals={wallet.totals} />);
  expect(html.match(/data-testid="token-net-USDC"[^>]*>([^<]*)</)?.[1]).toBe('258.00');
});
