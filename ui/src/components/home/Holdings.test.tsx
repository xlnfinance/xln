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
    creditorPolicy: { usdCreditLimitMinor: usdc(1_000), usdUsedMinor: usdc(100), usdRemainingMinor: usdc(900), tokens: [], reduceOnly: false },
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
  accounts, frameHeight: 7, jurisdiction: 'Testnet', totals: [total(1, true)], reserves: [place(1, usdc(75)), place(3, 0n)], onchain: [place(1, usdc(30))],
  usd: { onchain: 30, reserve: 75, secured: 40, risk: 100, owed: 12, pending: 0 },
} as unknown as WalletView;

const prepare = async (places = { accounts: true, reserve: true, onchain: true }) => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { useApp } = await import('../../runtime/store');
  // A static render reads the first state of the store, everything outside a component the present one.
  const tokenCatalog = ([[1, 'USDC'], [3, 'USDT']] as const).map(([id, symbol]) => ({ tokenId: asTokenId(id), symbol, name: symbol, decimals: asTokenDecimals(6) }));
  Object.assign(useApp.getInitialState(), { tokenCatalog, proMode: true, places, externalWallet: { native: 10n ** 16n, chainId: 1, rows: [], catalog: [] } });
  useApp.setState({ tokenCatalog });
};
const render = async (showZero: boolean, places?: { accounts: boolean; reserve: boolean; onchain: boolean }): Promise<string> => {
  await prepare(places);
  const { Holdings } = await import('./Holdings');
  return renderToStaticMarkup(<MemoryRouter><Holdings wallet={wallet} showZero={showZero} onOpenAccount={() => {}} /></MemoryRouter>);
};
const text = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

test('each Account comes first with its own tokens under it, then the reserve, then the own address', async () => {
  const html = await render(false);
  const order = [`data-counterparty-id="${HUBS[0]}"`, `data-counterparty-id="${HUBS[1]}"`, 'home-open-account', 'data-testid="holdings-reserve"', 'data-testid="holdings-onchain"', 'data-testid="home-gas"'];
  let at = -1;
  for (const mark of order) {
    const next = html.indexOf(mark, at + 1);
    expect(next, mark).toBeGreaterThan(at);
    at = next;
  }
  const [first, second] = html.split(/(?=<article[^>]*data-testid="account-row")/).slice(1);
  for (const words of ['Hub 1', '$165.00', 'At risk $125', 'Can send $640']) expect(first).toContain(words);
  for (const words of ['Hub 2', 'Closed after dispute', '−$112.00', 'You owe $112']) expect(second).toContain(words);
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
  const { BalanceCard } = await import('./BalanceCard');
  const html = renderToStaticMarkup(<MemoryRouter><BalanceCard wallet={wallet} token={undefined} lending={new Map([[1, usdc(25)]])} totals={wallet.totals} /></MemoryRouter>);
  expect(html.match(/data-testid="token-net-USDC"[^>]*>([^<]*)</)?.[1]).toBe('258.00');
});

test('every line is closed until the person opens it, and one legend stands on the first list', async () => {
  const html = await render(true);
  expect(html).not.toContain('aria-expanded="true"');
  for (const words of ['may owe', 'Can send', 'At risk']) expect(text(html)).not.toContain(words);
  expect(html.match(/data-testid="value-legend"/g)).toHaveLength(1);
});
