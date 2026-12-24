import { expect, mock, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

test('the notice about the backup follows the wallet, not the card as the page showed it before', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const before = (['document', 'window'] as const).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: new URL('https://wallet.test/') } });
  // The card still says "covered" while React draws the screen after the tower was removed.
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
      head: { appendChild: () => {} },
      createElement: () => ({ rel: '', href: '' }),
      querySelector: () => ({ getAttribute: () => 'yes' }),
      querySelectorAll: () => [],
    },
  });
  // Only the bundler knows the address of the worker file.
  mock.module('../../../frontend/static/push-wake-sw.js?url&no-inline', () => ({ default: '/push-wake-sw.js' }));
  const label = 'Not backed up: your balance is on this device only';
  const backup = spyOn(await import('../runtime/backup-state'), 'useBackupState').mockReturnValue({ label, state: 'none' });
  const { Sovereignty } = await import('./Sovereignty');
  const [, notice = ''] = renderToStaticMarkup(<MemoryRouter><Sovereignty /></MemoryRouter>).split('data-testid="backup-notice"');
  expect(notice.slice(0, notice.indexOf('Add watchtower'))).toContain(label);
  backup.mockRestore();
  for (const [name, descriptor] of before) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
