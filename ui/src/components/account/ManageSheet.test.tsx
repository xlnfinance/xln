import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { AccountView, WalletView } from '../../runtime/views';

const ensureDom = () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= {
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
};

const hubOn = (chainId: number): AccountView =>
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
      },
    },
  }) as unknown as AccountView;
const wallet = { entityId: '0x11'.padEnd(66, '0'), signerId: '0x11'.padEnd(42, '0'), summaries: [] } as unknown as WalletView;

test('load testing exists only for an account signed on a valueless chain, even when opened by tab id', async () => {
  ensureDom();
  const { ManageSheet } = await import('./ManageSheet');
  const { useApp } = await import('../../runtime/store');
  // Load testing is a Pro detail; static markup reads the initial store state.
  Object.assign(useApp.getInitialState(), { proMode: true });
  const render = (chainId: number) =>
    renderToStaticMarkup(
      <ManageSheet account={hubOn(chainId)} wallet={wallet} onClose={() => {}} initialTab="load-testing" />,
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
        wallet={wallet} onClose={() => {}} initialTab="dispute" />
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
