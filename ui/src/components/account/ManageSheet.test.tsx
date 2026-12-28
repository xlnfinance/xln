import { afterAll, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { AccountView, WalletView } from '../../runtime/views';

const ensureDom = () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= { querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
};

const hubOn = (chainId: number, state: object = {}): AccountView =>
  ({
    counterpartyId: '0xdfcb'.padEnd(66, '0'),
    label: 'Hub 1',
    isHub: true,
    isLeft: true,
    tokens: [],
    disputed: false,
    dispute: 'none',
    settlement: 'none',
    doc: {
      currentFrame: { height: 1, timestamp: 1_000 },
      state: {
        domain: { chainId, depositoryAddress: '' },
        requestedRebalance: new Map(),
        rebalanceFeePolicies: new Map(),
        ...state,
      },
    },
  }) as unknown as AccountView;

const depositoryAddress = `0x${'dd'.repeat(20)}`;
const ownNetwork = { chainId: 31337, depositoryAddress };

/** Static markup reads the initial store state. The wallet holds the asset list of one network at a time. */
const loadAssets = async (network: typeof ownNetwork): Promise<void> => {
  const { useApp } = await import('../../runtime/store');
  Object.assign(useApp.getInitialState(), {
    externalWallet: { depository: network.depositoryAddress, chainId: network.chainId },
    tokenCatalog: [{ tokenId: 7, symbol: 'EURX', name: 'Euro', decimals: 6 }],
  });
};
const otherNetwork = { chainId: 1, depositoryAddress: `0x${'ee'.repeat(20)}` };
afterAll(async () => {
  const { useApp } = await import('../../runtime/store');
  Object.assign(useApp.getInitialState(), { externalWallet: null, tokenCatalog: [], keptTerms: [] });
});

test('every tab names assets by the list of its own network, and nobody waits for the fee of a person', async () => {
  ensureDom();
  const [{ ManageSheet }, { tokenChoices }] = await Promise.all([import('./ManageSheet'), import('../choices')]);
  const account = hubOn(31337, { domain: ownNetwork });
  const render = (shown: AccountView, tab: 'token' | 'credit' | 'collateral') =>
    renderToStaticMarkup(<ManageSheet account={shown} wallet={wallet} part={{ id: tab, tokenId: 7 }} onPart={() => {}} startTokenId={7} />);
  await loadAssets(otherNetwork);
  for (const tab of ['token', 'credit'] as const) {
    expect(render(account, tab)).not.toContain('EURX');
    expect(render(account, tab)).toContain('The assets of this network are not loaded yet.');
  }
  await loadAssets(ownNetwork);
  // A closed list draws no rows, so its row is built here from the same assets.
  expect(render(account, 'token')).toContain('data-testid="add-token"');
  expect(tokenChoices([7]).map(({ name, note }) => [name, note])).toEqual([['EURX', 'Euro']]);
  expect(render(account, 'credit')).toContain('EURX');
  expect(render(account, 'collateral')).toContain('Waiting for the fee of this hub…');
  const person = render({ ...account, isHub: false }, 'collateral');
  expect(person).toContain('is not a hub and names no fee for collateral');
  expect(person).not.toContain('Waiting for');
  // The person can still read the tab and its amount field.
  expect(person).toContain('collateral-amount');
});

test('savings say what an early close costs and what a dispute does to them', async () => {
  ensureDom();
  const { LendingClose, shouldRequireEarlyCloseReconfirm } = await import('../LendingClose');
  expect(shouldRequireEarlyCloseReconfirm(null, { endsAt: 1, interest: 50n })).toBe(true);
  expect(shouldRequireEarlyCloseReconfirm({ endsAt: 1, interest: 50n }, { endsAt: 1, interest: 50n })).toBe(false);
  expect(shouldRequireEarlyCloseReconfirm(null, null)).toBe(false);
  expect(shouldRequireEarlyCloseReconfirm(null, { endsAt: 1, interest: 0n })).toBe(false);
  const hub = hubOn(31337);
  const pool = {
    positionId: 'lend-1111111111111111', hubEntityId: hub.counterpartyId, lenderEntityId: wallet.entityId, tokenId: 1,
    principalAmount: 5_000n, closeAmount: 0n, matured: false, rateExpiresAt: null, interestBps: 100, termId: '1d' as const, updatedAt: 1,
  };
  const render = (
    status: string,
    disputed: boolean,
    endsIn = 60_000,
    accounts = [{ ...hub, disputed }],
    bankAheadMs?: number,
    hubClock?: { hubNowMs: number; observedMonoMs: number },
  ) =>
    renderToStaticMarkup(
      <LendingClose
        pool={{ ...pool, status, maturesAt: Date.now() + endsIn }}
        wallet={{ ...wallet, accounts }}
        bankAheadMs={bankAheadMs}
        hubClock={hubClock}
        onSubmitted={() => {}}
      />,
    );
  expect(render('open', false)).toContain('you lose 50 base units (Token #1) of interest');
  expect(render('open', false, -1)).not.toContain('lending-early-close');
  // Fast device clock (5s past maturity) must still warn when hub clock lags behind maturity.
  expect(render('open', false, -5_000, [{ ...hub, disputed: false }], -60_000)).toContain('lending-early-close');
  // Forward device clock jump with monotonic hubClock anchor must still warn.
  expect(render('open', false, -5_000, [{ ...hub, disputed: false }], 0, { hubNowMs: Date.now() - 60_000, observedMonoMs: performance.now() })).toContain('lending-early-close');
  expect(render('queued', false)).not.toContain('lending-early-close');
  expect(render('open', true)).toContain('The dispute pays them with the interest earned until it started.');
  expect(render('open', true)).not.toContain('lending-early-close');
  // The finished dispute has closed the Account.
  expect(render('disputed', true, 60_000, [])).toContain('What the hub could pay is in your reserve.');

  // Clock skew where hub reports matured closeAmount while local clock lags behind maturity.
  const skewedHtml = renderToStaticMarkup(
    <LendingClose
      pool={{ ...pool, status: 'open', closeAmount: 5_050n, matured: true, maturesAt: Date.now() + 5_000 }}
      wallet={{ ...wallet, accounts: [{ ...hub, disputed: false }] }}
      onSubmitted={() => {}}
    />,
  );
  expect(skewedHtml).toContain('lending-early-close');
  expect(skewedHtml).toContain('first signed Account frame fixes whether you receive 5000 base units (Token #1) or 5050 base units (Token #1) when the hub pays');
  expect(skewedHtml).not.toContain('guarantees');
  expect(skewedHtml).toContain('Request withdrawal of 5000 base units (Token #1)');
  expect(skewedHtml).not.toContain('Close and receive 5050 base units (Token #1)');
  expect(skewedHtml).not.toContain('Request withdrawal of 5050 base units (Token #1)');

  // Exact formatting must never round sub-cent principal up (1.006 USDC != 1.01 USDC).
  await loadAssets(ownNetwork);
  const subCentHtml = renderToStaticMarkup(
    <LendingClose
      pool={{ ...pool, tokenId: 7, principalAmount: 1_006_000n, closeAmount: 1_016_060n, status: 'open', matured: true, maturesAt: Date.now() + 5_000 }}
      wallet={{ ...wallet, accounts: [{ ...hubOn(31337, { domain: ownNetwork }), disputed: false }] }}
      onSubmitted={() => {}}
    />,
  );
  expect(subCentHtml).toContain('1.006 EURX');
  expect(subCentHtml).not.toContain('1.01 EURX');

  const maturedHtml = renderToStaticMarkup(
    <LendingClose
      pool={{ ...pool, status: 'open', closeAmount: 5_050n, matured: true, maturesAt: Date.now() - 1 }}
      wallet={{ ...wallet, accounts: [{ ...hub, disputed: false }] }}
      onSubmitted={() => {}}
    />,
  );
  expect(maturedHtml).not.toContain('lending-early-close');
  expect(maturedHtml).toContain('5050 base units (Token #1)');
});

test('a notice of new fees names the asset of its own network, ends on its day and remembers the answer', async () => {
  ensureDom();
  const [{ TermChangeNotice }, { useApp }] = await Promise.all([import('../TermChangeNotice'), import('../../runtime/store')]);
  const saved = new Map<string, string>();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) },
  });
  const hubEntityId = hubOn(31337).counterpartyId;
  const previous = { policyVersion: 1, baseFee: 100_000n, gasFee: 0n, liquidityFeeBps: 1n, updatedAt: 1, noticePeriodSeconds: 60 };
  const notice = (effectiveAt: number): string => {
    const account = hubOn(31337, {
      leftEntity: wallet.entityId,
      rightEntity: hubEntityId,
      domain: ownNetwork,
      rebalanceFeePolicies: new Map([[7, { right: { ...previous, policyVersion: 2, baseFee: 200_000n, effectiveAt, previous } }]]),
    });
    return renderToStaticMarkup(<MemoryRouter><TermChangeNotice accounts={[account]} /></MemoryRouter>);
  };
  const tomorrow = Date.now() + 86_400_000;
  try {
    // Asset 7 of another network is not the asset 7 of this Account.
    await loadAssets(otherNetwork);
    expect(notice(tomorrow)).toContain('the fixed fee for collateral from 100000 base units of token #7 to 200000 base units of token #7');
    await loadAssets(ownNetwork);
    expect(notice(tomorrow)).toContain('the fixed fee for collateral from 0.1 EURX to 0.2 EURX');
    // The last signed frame is older than the change, but the day of the change has come.
    expect(notice(Date.now() - 1)).toBe('');
    const answer = `${wallet.entityId}:${hubEntityId}:7:2`;
    useApp.getState().keepTerms(answer);
    expect(JSON.parse(saved.get('xln-ui-kept-terms') ?? 'null')).toEqual([answer]);
    Object.assign(useApp.getInitialState(), { keptTerms: [answer] });
    expect(notice(tomorrow)).toBe('');
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
  }
});

const wallet = { name: 'Me', entityId: '0x11'.padEnd(66, '0'), signerId: '0x11'.padEnd(42, '0'), summaries: [] } as unknown as WalletView;

test('an open settlement offers only the step that can still be taken, and names the batch it waits in', async () => {
  ensureDom();
  const { SettlementCard } = await import('./SettlementCard');
  const open = {
    workspaceHash: `0x${'5e'.repeat(32)}`, ops: [{ type: 'c2r', tokenId: 1, amount: 5n }], opCount: 1,
    lastModifiedByLeft: true, executorIsLeft: true, status: 'awaiting_counterparty', revision: 1, memo: '',
    leftSigned: false, rightSigned: false, cancellable: true,
  };
  const render = (isLeft: boolean, doc: object, jBatchState?: unknown) => {
    const account = {
      ...hubOn(31337),
      isLeft,
      doc: { state: { jNonce: 0 }, shadow: {}, ...doc },
    };
    const w = jBatchState ? { ...wallet, frame: { activeEntity: { core: { jBatchState } } } } : wallet;
    return renderToStaticMarkup(<MemoryRouter><SettlementCard account={account as unknown as AccountView} wallet={w as unknown as WalletView} /></MemoryRouter>);
  };
  const ours = render(true, { settlement: open });
  expect(ours).toContain('Cancel settlement');
  expect(ours).not.toContain('settlement-sign');
  const theirs = render(false, { settlement: open });
  expect(theirs).toContain('Refuse settlement');
  expect(theirs).toContain('settlement-sign');
  const silent = render(true, { settlementPending: true });
  expect(silent).toContain('Hub 1 has not answered your last step yet.');
  expect(silent).not.toContain('<button');
  const signed = { ...open, status: 'submitted', leftSigned: true, rightSigned: true, cancellable: false, nonceAtSign: 3 };
  for (const status of ['ready_to_submit', 'submitted']) {
    expect(render(true, { settlement: { ...signed, status } })).toContain('href="/batch"');
  }
  const emptyBatch = { batch: { settlements: [], collateralToReserve: [] } };
  const submittedOurs = render(true, { settlement: signed }, emptyBatch);
  expect(submittedOurs).toContain('settlement-requeue');
  expect(submittedOurs).not.toContain('settlement-sign');
  expect(submittedOurs).not.toContain('settlement-cancel');
  const queuedInDraft = {
    batch: {
      settlements: [],
      collateralToReserve: [{ nonce: 3, counterparty: hubOn(31337).counterpartyId }],
    },
  };
  expect(render(true, { settlement: signed }, queuedInDraft)).not.toContain('settlement-requeue');
  const busySent = { batch: { settlements: [], collateralToReserve: [] }, sentBatch: { batch: { settlements: [], collateralToReserve: [] } } };
  expect(render(true, { settlement: signed }, busySent)).not.toContain('settlement-requeue');
  expect(render(true, { settlement: signed, shadow: { observedSettledNonce: 3 } }, emptyBatch)).not.toContain('settlement-requeue');
  const readyPending = { ...signed, status: 'ready_to_submit' };
  expect(render(true, { settlement: readyPending, settlementPending: true }, emptyBatch)).toContain('settlement-requeue');
  expect(render(true, { settlement: signed, shadow: { observedSettledNonce: 3 } }, emptyBatch)).toContain('Confirmed on-chain');
  expect(render(false, { settlement: signed }, emptyBatch)).not.toContain('<button');
  expect(render(false, { settlement: signed }, emptyBatch)).not.toContain('href="/batch"');
});

test('confirmSettlementRequeue waits for delayed commit, distinguishes read error and timeout', async () => {
  ensureDom();
  const { confirmSettlementRequeue } = await import('./SettlementCard');
  const selfId = wallet.entityId;
  const peerId = hubOn(31337).counterpartyId;
  const empty = { jBatchState: { batch: { settlements: [], collateralToReserve: [] } } };
  const queued = { jBatchState: { batch: { settlements: [], collateralToReserve: [{ nonce: 3, counterparty: peerId }] } } };
  let polls = 0;
  const waitImmediate = async (predicate: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 4; i++) if (await predicate()) return;
    throw new Error('TIMEOUT: settlement-requeue');
  };
  expect(await confirmSettlementRequeue(
    async () => (++polls < 3 ? empty : queued) as never,
    selfId,
    peerId,
    3,
    waitImmediate as never,
  )).toBe('queued');
  expect(await confirmSettlementRequeue(
    async () => { throw new Error('rpc down'); },
    selfId,
    peerId,
    3,
    waitImmediate as never,
  )).toBe('read_error');
  expect(await confirmSettlementRequeue(
    async () => empty as never,
    selfId,
    peerId,
    3,
    waitImmediate as never,
  )).toBe('not_queued');
});

test('load testing exists only for an account signed on a valueless chain, even when opened by tab id', async () => {
  ensureDom();
  const { ManageSheet } = await import('./ManageSheet');
  const { useApp } = await import('../../runtime/store');
  // Load testing is a Pro detail; static markup reads the initial store state.
  Object.assign(useApp.getInitialState(), { proMode: true });
  const render = (chainId: number) =>
    renderToStaticMarkup(
      <ManageSheet account={hubOn(chainId)} wallet={wallet} part={{ id: 'load-testing' }} onPart={() => {}} startTokenId={7} />,
    );
  const testnet = render(31337);
  expect(testnet).toContain('manage-tab-load-testing');
  expect(testnet).toContain('load-test-start');
  for (const valuable of [1, 8453, 728126428]) {
    const html = render(valuable);
    expect(html).toContain('manage-tab-collateral');
    expect(html).not.toContain('load-test');
  }
});

test('a dispute can start only once the other side has signed the account, and the reason stands beside the button', async () => {
  ensureDom();
  const { ManageSheet } = await import('./ManageSheet');
  const account = hubOn(31337);
  const render = (peerHanko?: string) => renderToStaticMarkup(
    <MemoryRouter>
      <ManageSheet account={{ ...account, doc: { ...account.doc, ...(peerHanko ? { counterpartyDisputeProofHanko: peerHanko } : {}) } }}
        wallet={wallet} part={{ id: 'dispute' }} onPart={() => {}} startTokenId={7} />
    </MemoryRouter>,
  );
  const button = (html: string) => html.match(/<button[^>]*data-testid="dispute-prepare"[^>]*>/)?.[0];
  const unsigned = render();
  expect(unsigned).toContain('Hub 1 has not signed this account yet');
  expect(button(unsigned)).toContain('disabled=""');
  const signed = render('0x1234');
  expect(signed).not.toContain('data-testid="dispute-unsigned"');
  expect(button(signed)).toBeDefined();
  expect(button(signed)).not.toContain('disabled=""');
});

test('the parts of Manage have the same names for a hub and a person, and the credit you give says what you can lose', async () => {
  ensureDom();
  await loadAssets(ownNetwork);
  const [{ ManageSheet }, { manageParts }] = await Promise.all([import('./ManageSheet'), import('./manage-parts')]);
  const token = { tokenId: 7, derived: { peerCreditLimit: 50_000_000n, outPeerCredit: 20_000_000n, ownCreditLimit: 0n, collateral: 0n } };
  const hub = { ...hubOn(31337, { domain: ownNetwork }), tokens: [token] } as unknown as AccountView;
  const person = { ...hub, label: 'Alice', isHub: false };
  const render = (shown: AccountView, id: 'extend' | 'credit' | null) =>
    renderToStaticMarkup(<MemoryRouter><ManageSheet account={shown} wallet={wallet} part={{ id }} onPart={() => {}} startTokenId={7} /></MemoryRouter>);
  for (const shown of [hub, person]) {
    const html = render(shown, null);
    for (const part of manageParts(shown)) expect(html).toContain(`<span>${part.label}</span>`);
    expect(html).not.toContain('account-inspector');
  }
  const extend = render(person, 'extend');
  expect(extend).toContain('You can lose up to 50.00 EURX if Alice never pays.');
  // Only the other side can raise the line that it gives, and nobody would see a request in the wallet of a person.
  expect(render(person, 'credit')).toContain('Only Alice can change it');
  expect(render(person, 'credit')).not.toContain('credit-request');
  expect(render(hub, 'credit')).toContain('credit-request');
  // While a dispute runs, only the dispute can be opened.
  const frozen = render({ ...person, disputed: true, dispute: 'active' }, 'extend');
  expect(frozen).not.toContain('extend-credit-inspector');
  expect(frozen).toMatch(/disabled=""[^>]*data-testid="manage-tab-extend"/);
  expect(frozen).not.toMatch(/disabled=""[^>]*data-testid="manage-tab-dispute"/);
});
