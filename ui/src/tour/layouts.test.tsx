import { expect, spyOn, test } from 'bun:test';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { AccountView, WalletView } from '../runtime/views';
import { account, context, owner, step, wallet } from './fixtures';
import { FIRST_STEPS } from './first-steps';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
  documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
  head: { appendChild: () => {} },
  querySelector: () => null,
  createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const network = { depositoryAddress: `0x${'dd'.repeat(20)}`, chainId: 31337 };
const core = {
  config: { jurisdiction: network, validators: ['signer'] },
  reserves: new Map(),
  debtTotals: { outgoing: new Map(), incoming: new Map() },
};
const onTestnet = (accounts: WalletView['accounts']): WalletView =>
  wallet({ accounts, frame: { activeEntity: { core } } as unknown as NonNullable<WalletView['frame']> });

const hub = account({
  label: 'Harbour Bank',
  doc: {
    state: {
      domain: network, leftEntity: owner, rightEntity: 'hub', deltas: new Map(), subcontracts: new Map(),
      requestedRebalance: new Map(),
    },
    lendingBalances: new Map(),
  } as unknown as AccountView['doc'],
});

/** The menu of the wallet is on the screen in every layout. */
const MENU = ['nav-home', 'nav-manage', 'nav-activity', 'nav-batch', 'nav-settings'];

async function controls(screen: ReactElement, shown: WalletView): Promise<Set<string>> {
  const views = await import('../runtime/views');
  const spy = spyOn(views, 'useWallet').mockReturnValue(shown);
  try {
    const html = renderToStaticMarkup(<MemoryRouter>{screen}</MemoryRouter>)
      // A closed line shows its title only.
      .replace(/<details(?![^>]*\sopen)[^>]*>(<summary[^>]*>.*?<\/summary>).*?<\/details>/gs, '$1');
    return new Set([...MENU, ...[...html.matchAll(/data-testid="([^"]+)"/g)].map(match => match[1]!)]);
  } finally {
    spy.mockRestore();
  }
}

test('in every layout of Home each first step points at a control that is on the screen', async () => {
  const { Home } = await import('../screens/Home');
  const { Desk } = await import('../screens/Desk');
  const { CompactOverview } = await import('../Ledger');
  const missing: string[] = [];
  for (const [layout, screen] of [['overview', <Home />], ['compact', <CompactOverview />], ['desk', <Desk />]] as const) {
    for (const accounts of [[hub], []]) {
      const shown = onTestnet(accounts);
      const ids = await controls(screen, shown);
      const dom = { has: (id: string) => ids.has(id), value: () => '', text: () => '' };
      for (const row of accounts.length ? FIRST_STEPS : [step('faucet')]) {
        const { target } = row.guide(context({ wallet: shown, dom }));
        if (!ids.has(target)) missing.push(`${layout}, ${accounts.length} accounts, ${row.id}: ${target}`);
      }
    }
  }
  expect(missing).toEqual([]);
});
