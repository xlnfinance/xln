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
    doc: { state: { requestedRebalance: new Map(), requestedRebalanceFeeState: new Map() }, lendingBalances: new Map(lending) },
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
  accounts, frameHeight: 7, entityId: `0x${'01'.repeat(32)}`, jurisdiction: 'Testnet', summaries: [], totals: [total(1, true)], reserves: [place(1, usdc(75)), place(3, 0n)], onchain: [place(1, usdc(30))],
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
  for (const words of ['Hub 1', '$165.00', 'Unsecured $125', 'Can send $640']) expect(first).toContain(words);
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
  // Closed, the card draws no bar: its width would set the scale of all others.
  expect(html).not.toContain('vv-bar');
  expect(html.match(/data-testid="token-net-USDC"[^>]*>([^<]*)</)?.[1]).toBe('258.00');
});

test('every line is closed until the person opens it, and one legend stands on the first list', async () => {
  const html = await render(true);
  expect(html).not.toContain('aria-expanded="true"');
  for (const words of ['may owe', 'Can send', 'Unsecured $']) expect(text(html)).not.toContain(words);
  expect(html.match(/data-testid="value-legend"/g)).toHaveLength(1);
  expect(html.match(/class="vv-key"/g)).toHaveLength(1);
});

test('every number of the total is the sum of the rows under it', async () => {
  await prepare();
  const { walletTokenTotals } = await import('../../runtime/financial/token-totals');
  const { usdOf } = await import('../../runtime/financial/prices');
  const { BalanceCard } = await import('./BalanceCard');
  const { peerLimitUsd } = await import('./CreditDetails');
  const { reserves, onchain } = wallet;
  const totals = walletTokenTotals({ onchain, reserves, accounts, jurisdiction: 'Testnet', debtTotals: { incoming: new Map(), outgoing: new Map() } });
  const usd = (key: 'secured' | 'risk' | 'owed' | 'reserve' | 'onchain') => totals.reduce((sum, row) => sum + usdOf(row.tokenId, row[key]), 0);
  // The coin for fees is a row too, and the real wallet counts it in what is on-chain.
  const gas = Number((await render(true)).match(/data-testid="home-gas".*?aria-label="[^"]*Secured \$([\d.,]+)/s)![1]);
  const whole = { ...wallet, totals, usd: { ...wallet.usd, secured: usd('secured'), risk: usd('risk'), owed: -usd('owed'), reserve: usd('reserve'), onchain: usd('onchain') + gas } } as WalletView;
  const { walletLendingBalance } = await import('../../runtime/financial/lending-balance');
  const top = text(renderToStaticMarkup(<MemoryRouter><BalanceCard wallet={whole} token={undefined} lending={walletLendingBalance(whole)} totals={totals} /></MemoryRouter>));
  const rows = await render(true);
  // Money without another side is secured, and the green part of an Account is collateralized: the total holds both.
  for (const [name, inRows] of [['Secured on the network', '(?:Secured|Collateralized)'], ['Unsecured', 'Unsecured'], ['You owe', 'You owe']] as const) {
    const parts = [...rows.matchAll(new RegExp(`${inRows} \\$([\\d.,]+?)(?=[."]?(?: |"))`, 'g'))].map(match => Number(match[1]!.replaceAll(',', '')));
    expect(parts.length, name).toBeGreaterThan(0);
    const total = Number(top.match(new RegExp(`${name} \\$([\\d.,]+)`))![1]!.replaceAll(',', ''));
    expect(total, name).toBeCloseTo(parts.reduce((sum, part) => sum + part, 0), 2);
  }
  expect(top).toContain('with $25.00 of savings');
  expect(top).toContain('with $100.00 of loans');
  // One limit for all tokens of an Account is counted once.
  const [first] = accounts;
  expect(peerLimitUsd({ tokens: [...first!.tokens, ...first!.tokens], creditorPolicy: { ...first!.creditorPolicy, tokens: [{ tokenId: 1, usdMinor: 0n }] } as never })).toBe(1000);
});

test('opened, an Account gives its bar to its tokens, and its limits are words', async () => {
  await prepare();
  const { VisualValue } = await import('../value/VisualValue');
  const { accountPosition } = await import('../rcpan/position');
  const draw = (open: boolean) => renderToStaticMarkup(
    <VisualValue name="Hub 1" value="$140.00" size="account" position={accountPosition(accounts[0]!)} ownBar="closed" open={open}>inside</VisualValue>);
  expect(draw(false)).toContain('data-usd="140"');
  expect(draw(true)).not.toContain('data-usd');
  for (const html of [draw(false), draw(true)]) expect(html).not.toContain('vv-line');
});

test('Home reads only accounts of the selected Entity, even when zero balances are shown', async () => {
  await prepare();
  const { Holdings } = await import('./Holdings');
  const selected = {
    ...wallet,
    jurisdiction: 'Tron',
    accounts: [accounts[0]!],
    get summaries(): WalletView['summaries'] {
      throw new Error('Holdings must not look up accounts of other Entities');
    },
  };
  for (const showZero of [true, false]) {
    const html = renderToStaticMarkup(<MemoryRouter><Holdings wallet={selected} showZero={showZero} onOpenAccount={() => {}} /></MemoryRouter>);
    expect(html).toContain(HUBS[0]!);
    expect(html).not.toContain(HUBS[1]!);
    expect(html.match(/data-testid="account-row"/g)).toHaveLength(1);
  }
});

test('the names of both on-chain balances open explanations, including when the lists are empty', async () => {
  await prepare();
  const { Holdings } = await import('./Holdings');
  const empty = { ...wallet, reserves: [], onchain: [] };
  const html = renderToStaticMarkup(<MemoryRouter><Holdings wallet={empty} showZero={false} onOpenAccount={() => {}} /></MemoryRouter>);
  for (const label of ['Reserve', 'External on-chain']) {
    expect(html).toContain('class="money-term">' + label + '</button>');
  }
});

test('an incomplete external read never looks empty, and gas alone counts as a balance', async () => {
  await prepare();
  const { useApp } = await import('../../runtime/store');
  const { Holdings } = await import('./Holdings');
  const state = useApp.getInitialState();
  const before = state.externalWallet;
  const empty = { ...wallet, onchain: [], usd: { ...wallet.usd, onchain: 0 } };
  const renderExternal = (externalWallet: unknown) => {
    Object.assign(state, { externalWallet });
    const html = renderToStaticMarkup(<MemoryRouter><Holdings wallet={empty} showZero={false} onOpenAccount={() => {}} /></MemoryRouter>);
    return html.split('data-testid="holdings-onchain"')[1]!;
  };
  try {
    for (const [snapshot, message] of [
      [null, 'Loading balance'],
      [{ native: null, rows: [] }, 'Balance unavailable'],
      [{ native: 0n, rows: [{ error: 'RPC unavailable' }] }, 'Balance unavailable'],
    ] as const) {
      const html = renderExternal(snapshot);
      expect(html).toContain(message);
      expect(html).not.toContain('No tokens here yet.');
      expect(html).not.toContain('$0.00');
    }
    expect(renderExternal({ native: 1n, rows: [], chainId: 728126428 })).toContain('0.000001 TRX');
    expect(renderExternal({ native: 1n, rows: [], chainId: 1 })).toContain('&lt;0.000001 ETH');
    const manual = renderExternal({ native: 10n ** 18n, rows: [], chainId: 31339 });
    expect(manual).toContain('1 native coin');
    expect(manual).toContain('No USD rate');
    // The section also contains a dollar scale. Check the value of the coin itself.
    const gas = manual.split('data-testid="home-gas"')[1];
    expect(gas).toContain('aria-label="native coin: 1 native coin, No USD rate"');
    expect(gas).not.toMatch(/ETH|\$[0-9]/);
    expect(renderExternal(before)).toContain('home-gas');
    expect(renderExternal(before)).not.toContain('No tokens here yet.');
    expect(renderExternal({ native: 0n, rows: [] })).toContain('No tokens here yet.');
  } finally {
    state.externalWallet = before;
  }
});

test('a row outside Accounts says dollars and the token with its unit, as the heading adds them', async () => {
  const [reserve, onchain] = (await render(false)).split('data-testid="holdings-reserve"')[1]!.split('data-testid="holdings-onchain"');
  expect(text(reserve!)).toContain('USDC $75.00 75.00 USDC');
  expect(text(onchain!)).toContain('USDC $30.00 30.00 USDC');
  expect(text(onchain!)).toMatch(/ETH \$[\d.]+ 0\.01 ETH/);
});

test('the sum of an Account with one token is written once', async () => {
  const { VisualValue } = await import('../value/VisualValue');
  const html = renderToStaticMarkup(<VisualValue name="USDC" value="250.00 USDC" written position={null} />);
  expect(html).toContain('aria-label="USDC: 250.00 USDC"');
  expect(text(html)).not.toContain('250.00');
});

test('the line under the total names every kind of money of the Entity once, the debt last among all Accounts', async () => {
  await prepare();
  const { EntityBar } = await import('./EntityBar');
  const draw = (tokenId?: number) => renderToStaticMarkup(<EntityBar wallet={wallet} lending={new Map([[1, -usdc(100)]])} tokenId={tokenId} />);
  const html = draw(1);
  expect([...html.split('eb-key')[0]!.matchAll(/data-kind="(\w+)"/g)].map(match => match[1])).toEqual(['onchain', 'reserve', 'secured', 'risk', 'owe']);
  for (const words of ['External on-chain $30 Reserve $75', 'All accounts Collateralized $40 Unsecured $100 You owe $112']) expect(text(html)).toContain(words);
  expect(html).not.toContain('Unused credit');
});
