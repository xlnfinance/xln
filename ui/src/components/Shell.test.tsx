import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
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
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= {
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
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
