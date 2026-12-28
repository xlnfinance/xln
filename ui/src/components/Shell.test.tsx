import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { WalletView } from '../runtime/views';
import { prepareDom } from '../testing/dom';
import { owner, wallet } from '../testing/wallet';
import { boardDeviceStatus } from './wallet-screen';

test('an invitation never implies the device has caught up to the board', () => {
  expect(boardDeviceStatus(undefined).title).toBe('Waiting for the local board record');
  const pending = boardDeviceStatus(0);
  expect(pending.title).toBe('Waiting for the full state');
  expect(pending.note).toContain('Keep both wallets open');
  expect(boardDeviceStatus(0, true).title).toBe('Waiting for quorum');
  const ready = boardDeviceStatus(7);
  expect(ready.title).toBe('This device has the full state');
  expect(ready.note).toContain('signed frame 7');
});

/** The shell around one screen, as the first paint shows it. */
const openShell = async () => {
  prepareDom();
  const guide = spyOn(await import('./guide/Guide'), 'Guide').mockReturnValue(null as never); // It measures the window.
  const { Shell } = await import('./Shell');
  const at = (path: string) =>
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <Shell><p>screen body</p></Shell>
      </MemoryRouter>,
    );
  return { at, close: () => guide.mockRestore() };
};

test('keys, backup and the RPC setting stay reachable before any balance is read', async () => {
  const { at, close } = await openShell();
  for (const path of ['/sovereignty', '/settings']) expect(at(path)).toContain('screen body');
  for (const path of ['/', '/pay', '/move']) expect(at(path)).not.toContain('screen body');
  close();
});

test('an offline wallet says so, and what becomes of a payment that is already sent', async () => {
  const { at, close } = await openShell();
  const assets = spyOn(await import('../runtime/financial/external'), 'useExternalWalletSync')
    .mockReturnValue({ ready: false, error: 'Failed to fetch', sourceAdvance: null, retry: () => {} });
  expect(at('/')).toContain('Could not load your assets');
  expect(at('/')).not.toContain('local stack');
  const online = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  expect(at('/')).toContain('You are offline');
  expect(at('/')).toContain('so do not send it a second time');
  if (online) Object.defineProperty(navigator, 'onLine', online);
  else Reflect.deleteProperty(navigator, 'onLine');
  assets.mockRestore();
  close();
});

test('a persistent RPC error keeps the alert, Retry and RPC recovery visible even after a verified snapshot', async () => {
  const { nextExternalWalletSnapshotOnError } = await import('../runtime/financial/external');
  const firstFail = nextExternalWalletSnapshotOnError({ scopeKey: '', error: '', sourceAdvance: null }, 'scope-a', new Error('RPC_DOWN'));
  expect(firstFail.scopeKey).toBe('');
  const staleScopeFail = nextExternalWalletSnapshotOnError({ scopeKey: 'scope-other', error: '', sourceAdvance: null }, 'scope-a', new Error('RPC_DOWN'));
  expect(staleScopeFail.scopeKey).toBe('');
  const transientFail = nextExternalWalletSnapshotOnError({ scopeKey: 'scope-a', error: '', sourceAdvance: null }, 'scope-a', new Error('RPC_DOWN'));
  expect(transientFail.scopeKey).toBe('scope-a');

  const { at, close } = await openShell();
  const views = await import('../runtime/views');
  const core = {
    entityId: owner, height: 2, reserves: new Map(),
    config: { validators: ['signer'], shares: { signer: 1n }, threshold: 1n, jurisdiction: { name: 'Testnet', depositoryAddress: `0x${'dd'.repeat(20)}`, chainId: 31337 } },
  };
  const walletSpy = spyOn(views, 'useWallet').mockReturnValue({
    ...wallet({ frame: { activeEntity: { core } } as unknown as NonNullable<WalletView['frame']> }),
    signerId: 'signer',
  });
  const assets = spyOn(await import('../runtime/financial/external'), 'useExternalWalletSync')
    .mockReturnValue({ ready: true, error: 'RPC_DOWN', sourceAdvance: null, retry: () => {} });
  try {
    const html = at('/');
    expect(html).toContain('data-testid="asset-snapshot-status"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load your assets');
    expect(html).toContain('Retry');
    expect(html).toContain('screen body');
    assets.mockReturnValue({
      ready: true,
      error: 'stale block',
      sourceAdvance: { code: 'TRON_SNAPSHOT_SOURCE_ADVANCED', previousHeight: 41, currentHeight: 42 },
      retry: () => {},
    });
    expect(at('/')).not.toContain('data-testid="asset-snapshot-status"');
  } finally {
    assets.mockRestore();
    walletSpy.mockRestore();
    close();
  }
});

test('a wallet that was used on another device says so once, above the balance and above Pay', async () => {
  const { at, close } = await openShell();
  const findings = spyOn(await import('../runtime/backup-state'), 'useTowerFindings')
    .mockReturnValue([{ url: 'https://tower.example', state: 'newer', createdAt: 1_800_000_000_000 }]);
  for (const [path, content] of [['/', 'asset-snapshot-status'], ['/pay', 'asset-snapshot-status'], ['/sovereignty', 'screen body']] as const) {
    const page = at(path);
    const [before = '', ...after] = page.split('data-testid="tower-notice"');
    expect(after).toHaveLength(1);
    expect(before).not.toContain(content);
    expect(page).toContain('Load it before you pay from here.');
    expect(page).toContain('Load the newer state');
  }
  findings.mockRestore();
  close();
});

test('the column of a wide screen names every section and the bar of a phone keeps five', async () => {
  const { at, close } = await openShell();
  const [, column = '', bar = ''] = at('/lend').split('aria-label="Primary"');
  const ids = (html: string) => [...html.matchAll(/data-testid="nav-([a-z-]+)"/g)].map(match => match[1]);
  expect(ids(column)).toEqual(['home', 'manage', 'activity', 'batch', 'assets', 'lend', 'ownership', 'sovereignty', 'jurisdictions', 'settings', 'desk', 'inspector', 'clauses', 'copilot']);
  expect(ids(bar)).toEqual(['home', 'manage', 'activity', 'sovereignty', 'more']);
  const current = (html: string) => [...html.matchAll(/<a [^>]*aria-current="page"[^>]*>/g)].map(match => /href="([^"]+)"/.exec(match[0])?.[1]);
  expect(current(column)).toEqual(['/lend']);
  expect(current(bar)).toEqual(['/more']);
  const [, wide = '', narrow = ''] = at('/jurisdictions').split('aria-label="Primary"');
  expect(current(wide)).toEqual(['/jurisdictions']);
  expect(current(narrow)).toEqual(['/more']);
  close();
});

test('lending waits for the names of the assets, but not for a network that does not answer', async () => {
  prepareDom();
  const views = await import('../runtime/views');
  const external = await import('../runtime/financial/external');
  const { Shell } = await import('./Shell');
  const core = {
    entityId: owner, height: 2, reserves: new Map(),
    config: { validators: ['signer'], shares: { signer: 1n }, threshold: 1n, jurisdiction: { name: 'Testnet', depositoryAddress: `0x${'dd'.repeat(20)}`, chainId: 31337 } },
  };
  const own = wallet({ frame: { activeEntity: { core } } as unknown as NonNullable<WalletView['frame']> });
  const guide = spyOn(await import('./guide/Guide'), 'Guide').mockReturnValue(null as never);
  const lendingShown = (assets: Partial<ReturnType<typeof external.useExternalWalletSync>>, signerId = 'signer'): boolean => {
    const spies = [
      spyOn(views, 'useWallet').mockReturnValue({ ...own, signerId }),
      spyOn(external, 'useExternalWalletSync').mockReturnValue({ ready: false, error: '', sourceAdvance: null, retry: () => {}, ...assets }),
    ];
    try {
      return renderToStaticMarkup(<MemoryRouter initialEntries={['/lend']}><Shell><p>screen body</p></Shell></MemoryRouter>).includes('screen body');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };
  expect(lendingShown({ ready: true })).toBe(true);
  expect(lendingShown({})).toBe(false);
  // A loan may be due while the network cannot be read, and nothing is ever read for a wallet that only watches.
  expect(lendingShown({ error: 'RPC_DOWN' })).toBe(true);
  expect(lendingShown({}, '')).toBe(true);
  guide.mockRestore();
});
