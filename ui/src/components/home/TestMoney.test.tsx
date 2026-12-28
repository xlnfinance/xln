import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { HubDirectoryEntry } from '@xln/frontend/lib/utils/onboarding/hub-directory';
import type { WalletView } from '../../runtime/views';

const ensureDom = () => {
  const g = globalThis as Record<string, unknown> & { localStorage?: Storage; document?: Document };
  if (g['__XLN_UI_DIAGNOSTICS__'] === undefined) g['__XLN_UI_DIAGNOSTICS__'] = false;
  if (!g.document) {
    g.document = { querySelectorAll: () => [],
      documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
      head: { appendChild: () => {} },
      querySelector: () => null,
      createElement: () => ({ rel: '', href: '' }),
    } as unknown as Document;
  }
  if (g.localStorage) return;
  const map = new Map<string, string>();
  g.localStorage = {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: key => map.get(key) ?? null,
    key: index => [...map.keys()][index] ?? null,
    removeItem: key => { map.delete(key); },
    setItem: (key, value) => { map.set(key, String(value)); },
  };
};

const mockWallet = (disputed: boolean): WalletView =>
  ({
    entityId: '0x11'.padEnd(66, '0'),
    signerId: '0x11'.padEnd(42, '0'),
    jurisdiction: 'Test',
    accounts: [
      {
        counterpartyId: '0xdfcb'.padEnd(66, '0'),
        label: 'Hub 1',
        isHub: true,
        disputed,
        dispute: disputed ? 'frozen' : undefined,
      },
    ],
  }) as unknown as WalletView;

test('formatFaucetError humanizes ACCOUNT_FROZEN without exposing raw hex', async () => {
  ensureDom();
  globalThis.localStorage.setItem(
    'xln-ui-vaults',
    JSON.stringify([{ id: 'v-test', name: 'Test wallet', kind: 'test', createdAt: 1 }]),
  );
  globalThis.localStorage.setItem('xln-ui-active-vault', 'v-test');
  const { formatFaucetError, shouldOfferFreshTestWallet } = await import('./TestMoney');
  const formatted = formatFaucetError('ACCOUNT_FROZEN:0xdfcb344daf018c7e59e0fc6d49a4887a79a9e91550001de907162c94522038a6');
  expect(formatted).toBe('This hub account is frozen by an active dispute.');
  expect(formatted).not.toContain('0x');
  const lost = formatFaucetError('TIMEOUT: confirmed test payment');
  expect(lost).toContain('If this wallet was used on another device since, this one is behind: load the newer state in Settings.');
  expect(lost).not.toContain('TIMEOUT');
  expect(shouldOfferFreshTestWallet(true, true)).toBe(true);
  expect(shouldOfferFreshTestWallet(true, false)).toBe(false);
  expect(shouldOfferFreshTestWallet(false, true)).toBe(false);
});

test('TestMoney offers a fresh throwaway test wallet when a test wallet hub account is disputed', async () => {
  ensureDom();
  globalThis.localStorage.setItem(
    'xln-ui-vaults',
    JSON.stringify([{ id: 'v-test', name: 'Test wallet', kind: 'test', createdAt: 1 }]),
  );
  globalThis.localStorage.setItem('xln-ui-active-vault', 'v-test');
  const [{ TestMoney }, { useApp }] = await Promise.all([
    import('./TestMoney'),
    import('../../runtime/store'),
  ]);
  const app = useApp.getState();
  if (typeof app?.addVault !== 'function') return;
  const prevActive = app.activeVaultId;
  app.addVault({ id: 'v-test', name: 'Test wallet', kind: 'test', createdAt: 1 });
  app.setActiveVault('v-test');
  try {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TestMoney wallet={mockWallet(true)} />
      </MemoryRouter>,
    );
    expect(html).toContain('test-money-fresh-wallet');
    expect(html).toContain('Create a new test wallet');
    expect(html).not.toContain('ACCOUNT_FROZEN');
  } finally {
    await useApp.getState().removeVault('v-test');
    if (prevActive) useApp.getState().setActiveVault(prevActive);
  }
});

test('a wallet without a hub account offers the choice instead of promising a connection nobody is making', async () => {
  ensureDom();
  const { TestMoney } = await import('./TestMoney');
  const wallet = { ...mockWallet(false), accounts: [] };
  const html = renderToStaticMarkup(<MemoryRouter><TestMoney wallet={wallet} /></MemoryRouter>);
  expect(html).toContain('test-money-choose-hub');
  expect(html).not.toContain('Connecting your hub account');
  expect(html).not.toContain('No hub account yet');
  expect(html).not.toContain('Get $100 faucet');
  expect(html.match(/<button /g)).toHaveLength(1);
});

test('a restored wallet that is offline keeps its account and does not ask for a hub as if it had none', async () => {
  ensureDom();
  const { TestMoney } = await import('./TestMoney');
  // Nobody has told this device yet who the other side is.
  const [account] = mockWallet(false).accounts;
  const wallet = { ...mockWallet(false), names: new Map(), accounts: [{ ...account, isHub: false, frameHeight: 3 }] } as unknown as WalletView;
  const html = renderToStaticMarkup(<MemoryRouter><TestMoney wallet={wallet} /></MemoryRouter>);
  expect(html).not.toContain('No hub account yet');
  expect(html).toContain('Not connected to your hub yet. Your account and its balance are on this device.');
  expect(html).toContain('test-money-choose-hub');
});

test('a hub closed after a dispute stays in the picker with the reason, an open one is only named when it is typed', async () => {
  ensureDom();
  const { OpenAccountSheet, accountCandidates, existingAccountNote } = await import('./OpenAccountSheet');
  const jurisdiction = {
    name: 'Test', chainId: 31337, depositoryAddress: '0x22'.padEnd(42, '0'), entityRegistryAddress: '0x33'.padEnd(42, '0'),
  };
  const [closed, open] = ['0xdfcb'.padEnd(66, '0'), '0xaaaa'.padEnd(66, '0')];
  const wallet = {
    ...mockWallet(true),
    accounts: [
      { counterpartyId: closed, label: 'Hub 1', isHub: true, disputed: true, dispute: 'closed' },
      { counterpartyId: open, label: 'Hub 2', isHub: true, disputed: false, dispute: 'none' },
    ],
    hubs: new Set([closed, open]),
    names: new Map([[closed, 'Hub 1'], [open, 'Hub 2']]),
    summaries: [closed, open].map(entityId => ({ entityId, label: entityId, height: 1, jurisdiction })),
    frame: { activeEntity: { core: { config: { jurisdiction } } } },
  } as unknown as WalletView;
  const html = renderToStaticMarkup(<OpenAccountSheet wallet={wallet} onClose={() => {}} />);
  expect(html).toContain('open-account-choice');
  // Two counterparties can have one name, so every row shows the id. An offline hub says so and keeps its fees.
  const offline = { online: false, name: 'Hub 3' } as HubDirectoryEntry;
  expect(accountCandidates(wallet, new Map([['0xbbbb'.padEnd(66, '0'), offline]])).map(({ name, note, fact, refused }) => [name, fact, note, refused]))
    .toEqual([
      ['Hub 3', '0xbbbb…0000', 'Offline · fees not published yet', 'Offline · fees not published yet'],
      ['Hub 1', '0xdfcb…0000', 'Closed after a dispute, cannot be opened again', undefined],
    ]);
  expect(existingAccountNote({ label: 'Hub 1', disputed: true, dispute: 'closed' })).toContain('went to your reserve');
  expect(existingAccountNote({ label: 'Hub 1', disputed: true, dispute: 'active' })).toContain('is in a dispute');
  expect(existingAccountNote({ label: 'Hub 2', disputed: false, dispute: 'none' })).toContain('already have an account');
});

test('opening an account locks the credit and all three automatic collateral amounts until the command finishes', async () => {
  ensureDom();
  const { asTokenId } = await import('@xln/core/protocol/units');
  const { OpeningTerms, useOpeningTerms } = await import('./OpeningTerms');
  const targetId = '0x' + 'dd'.repeat(32);
  function Terms({ busy }: { busy: boolean }) {
    const terms = useOpeningTerms(asTokenId(1), {
      targetId, target: { entityId: targetId, isHub: true, label: 'Hub', height: 1 },
      verifiedHub: true, review: null, listedHub: undefined, invitation: null,
    });
    return <OpeningTerms terms={terms} busy={busy} collateralId="limits" />;
  }
  for (const busy of [false, true]) {
    const html = renderToStaticMarkup(<Terms busy={busy} />);
    const amounts = html.match(/<input[^>]*inputMode="decimal"[^>]*>/gi) ?? [];
    expect(amounts).toHaveLength(4);
    for (const input of amounts) expect(input.includes('disabled')).toBe(busy);
  }
});

test('an account opening that finishes after Escape or an entity switch leaves the next sheet alone', async () => {
  ensureDom();
  const { openingFeedback } = await import('./OpenAccountSheet');
  const { getAdapter, getEmbeddedEnv } = await import('../../runtime/adapter');
  const { useApp } = await import('../../runtime/store');
  const { activeEntityId, toasts } = useApp.getState();
  const owner = '0x' + 'aa'.repeat(32);
  const other = '0x' + 'bb'.repeat(32);
  let closes = 0;
  const begin = (mounted: { current: boolean }) =>
    openingFeedback(mounted, owner, () => { closes += 1; }, getAdapter(), getEmbeddedEnv());
  try {
    useApp.setState({ activeEntityId: owner, toasts: [] });
    const first = { current: true };
    const late = begin(first);
    first.current = false;
    const next = begin({ current: true });
    late.finish('Earlier request');
    expect(closes).toBe(0);
    expect(useApp.getState().toasts).toEqual([]);
    useApp.setState({ activeEntityId: other });
    next.finish('Other wallet');
    expect(closes).toBe(0);
    expect(useApp.getState().toasts).toEqual([]);
    useApp.setState({ activeEntityId: owner });
    begin({ current: true }).finish('Account requested');
    expect(closes).toBe(1);
    expect(useApp.getState().toasts.map(toast => toast.text)).toEqual(['Account requested']);
  } finally {
    useApp.setState({ activeEntityId, toasts });
  }
});

test('invited and manually selected hubs use the setup credit for their directory role', async () => {
  const { listedHubCredit } = await import('./OpenAccountSheet');
  const { parseHubDirectory } = await import('@xln/frontend/lib/utils/onboarding/hub-directory');
  const { asTokenId } = await import('@xln/core/protocol/units');
  const { openingAssetScope } = await import('../../runtime/financial/hub-opening');
  const usdc = asTokenId(1);
  for (const [roleSource, dollars, multi] of [
    ['operator-config', 50_000n, true],
    ['verified-gossip-profile', 10_000n, false],
  ] as const) {
    const [hub] = parseHubDirectory({ hubs: [{ entityId: '0x' + 'de'.repeat(32), online: true, roleSource }] });
    const { credit, multiAssetCredit } = listedHubCredit(hub, usdc);
    expect(credit).toBe(dollars * 1_000_000n);
    expect(openingAssetScope(credit, multiAssetCredit, true).useDefaults).toBe(multi);
    expect(openingAssetScope(credit + 1n, multiAssetCredit, true).useDefaults).toBe(false);
  }
  expect(listedHubCredit(undefined, usdc)).toEqual({ credit: 0n, multiAssetCredit: 0n });
});

test('only a confirmed hub on the exact invitation network can proceed outside the directory, without defaults', async () => {
  const { reviewInvitedHub } = await import('./OpenAccountSheet');
  const { parseHubDirectory } = await import('@xln/frontend/lib/utils/onboarding/hub-directory');
  const entityId = '0x' + 'dd'.repeat(32);
  const jurisdiction = { chainId: 31337, depositoryAddress: '0x' + 'cc'.repeat(20) };
  const invitation = { targetEntityId: entityId, jurisdictionId: 'stack:31337:' + jurisdiction.depositoryAddress };
  const peer = { entityId, label: 'Hub', height: 8, jurisdiction, isHub: true };
  const catalog = (chainId = jurisdiction.chainId, online = true) => parseHubDirectory({
    hubs: [{ entityId, online, roleSource: 'operator-config', metadata: { jurisdiction: { ...jurisdiction, chainId } } }],
  });
  expect(reviewInvitedHub(invitation, null, [peer]).ready).toBe(false);
  expect(reviewInvitedHub(invitation, undefined, [peer])).toMatchObject({ ready: true, defaults: false });
  expect(reviewInvitedHub(invitation, undefined, [peer]).warning).toContain('unavailable');
  expect(reviewInvitedHub(invitation, [], [peer])).toMatchObject({ ready: true, defaults: false });
  expect(reviewInvitedHub(invitation, [], [peer]).warning).toContain('outside');
  expect(reviewInvitedHub(invitation, [], []).problem).toContain('find this hub profile');
  expect(reviewInvitedHub(invitation, catalog(), [peer])).toMatchObject({ ready: true, defaults: true });
  expect(reviewInvitedHub(invitation, catalog(1), [peer]).ready).toBe(false);
  for (const mixed of [[...catalog(1, false), ...catalog()], [...catalog(), ...catalog(1, false)]]) {
    expect(reviewInvitedHub(invitation, mixed, [peer])).toMatchObject({ ready: true, defaults: true });
  }
  expect(reviewInvitedHub(invitation, catalog(31337, false), [peer]).ready).toBe(false);
  for (const rows of [undefined, [], catalog()]) {
    for (const profiles of [
      null, [], [{ ...peer, isHub: false }], [{ ...peer, entityId: '0x' + 'ee'.repeat(32) }],
      [{ ...peer, jurisdiction: { ...jurisdiction, chainId: 1 } }],
      [{ ...peer, jurisdiction: { ...jurisdiction, depositoryAddress: '0x' + 'ab'.repeat(20) } }],
      [{ ...peer, jurisdiction: { chainId: 31337 } }],
    ]) expect(reviewInvitedHub(invitation, rows, profiles)).toMatchObject({ ready: false, defaults: false });
  }
});

test('an invitation pins the hub for review and never falls back to another hub or network', async () => {
  ensureDom();
  const { OpenAccountSheet, hubInvitationIssue } = await import('./OpenAccountSheet');
  const local = mockWallet(false);
  const targetEntityId = '0x' + 'dd'.repeat(32);
  const jurisdiction = { chainId: 31337, depositoryAddress: '0x' + 'cc'.repeat(20), name: 'Test' };
  const invitation = { targetEntityId, jurisdictionId: 'stack:31337:' + jurisdiction.depositoryAddress };
  const wallet = {
    ...local, accounts: [], names: new Map(), hubs: new Set<string>(), summaries: [], name: 'Alice',
    frame: { activeEntity: { core: { entityId: local.entityId, config: { jurisdiction } } } } as unknown as WalletView['frame'],
  };
  expect(hubInvitationIssue(invitation, wallet)).toBeNull();
  expect(hubInvitationIssue({ ...invitation, targetEntityId: wallet.entityId }, wallet)).toContain('your own');
  const draw = (jurisdictionId: string) => renderToStaticMarkup(
    <OpenAccountSheet wallet={wallet} invitation={{ targetEntityId, jurisdictionId }} onClose={() => {}} />,
  );
  const review = draw(invitation.jurisdictionId);
  expect(review).toContain(targetEntityId);
  expect(review).toContain('Alice');
  expect(review).not.toContain('open-account-choice');
  expect(review).not.toContain('open-account-target');
  expect(review).toMatch(/<button[^>]*disabled[^>]*data-testid="open-account-submit"/);
  for (const wrong of ['stack:1:' + jurisdiction.depositoryAddress, 'stack:31337:0x' + 'bb'.repeat(20)]) {
    expect(draw(wrong)).toContain('another network');
    expect(draw(wrong)).not.toContain('open-account-submit');
  }
});

test('nextDemoRuntimeName increments Demo #N sequentially and shouldAutoResumeVault gates test runtimes', async () => {
  ensureDom();
  const [{ nextDemoRuntimeName, shouldAutoResumeVault }, { explainWalletError }] = await Promise.all([
    import('../../runtime/hosted'),
    import('../../../../frontend/src/lib/utils/ui/walletError'),
  ]);
  expect(nextDemoRuntimeName([])).toBe('Demo #1');
  expect(nextDemoRuntimeName([{ name: 'Demo #1' }, { name: 'Main' }, { name: 'Demo #4' }])).toBe('Demo #5');
  const testVault = { kind: 'test', deviceProtection: { salt: 'x' } };
  expect(shouldAutoResumeVault(testVault, { manualGate: false, hasPassword: false })).toBe(true);
  expect(shouldAutoResumeVault(testVault, { manualGate: false, hasPassword: false, standby: true })).toBe(false);
  expect(shouldAutoResumeVault(testVault, { manualGate: true, hasPassword: false })).toBe(false);
  expect(shouldAutoResumeVault(testVault, { manualGate: false, hasPassword: true })).toBe(true);
  expect(shouldAutoResumeVault({ kind: 'brainvault', deviceProtection: { salt: 'x' } }, { manualGate: false, hasPassword: true })).toBe(true);
  expect(shouldAutoResumeVault({ kind: 'mnemonic', deviceProtection: { salt: 'x' } }, { manualGate: false, hasPassword: true })).toBe(true);
  expect(shouldAutoResumeVault({ kind: 'brainvault', deviceProtection: { salt: 'x' } }, { manualGate: true, hasPassword: true })).toBe(false);
  expect(shouldAutoResumeVault({ kind: 'brainvault', deviceProtection: { salt: 'x' } }, { manualGate: false, hasPassword: true, signedOut: true })).toBe(false);
  expect(shouldAutoResumeVault({ kind: 'remote', deviceProtection: { salt: 'x' } }, { manualGate: false, hasPassword: false })).toBe(false);
  expect(shouldAutoResumeVault({ kind: 'brainvault' }, { manualGate: false, hasPassword: true })).toBe(false);
  expect(explainWalletError('WALLET_OPEN_IN_OTHER_TAB')).toContain('This wallet is open in another tab');
  expect(explainWalletError('EMBEDDED_ENV_MISSING')).toContain('The local runtime was interrupted during startup');
});
