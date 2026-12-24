import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { PendingNumberedRegistration } from '@xln/core/runtime/types';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
  documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
  head: { appendChild: () => {} },
  querySelector: () => null,
  createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { BoardForm, RegistrationsUnderWay } = await import('./Formation');
const { useApp } = await import('../runtime/store');

const me = `0x${'11'.repeat(20)}`;
const page = (signerId = me) => renderToStaticMarkup(
  <MemoryRouter>
    <BoardForm signerId={signerId} network="Testnet" chainId={31_337} registry={`0x${'22'.repeat(20)}`} busy={false} setBusy={() => {}} />
  </MemoryRouter>,
);

test('the company form comes back as it was typed, until the wallet is locked', () => {
  useApp.getState().keepFormationDraft({
    network: 'Testnet', signerId: me, name: 'Corner Bakery', quorum: '2', approval: null,
    directors: [{ address: me, weight: '1' }, { address: `0x${'33'.repeat(20)}`, weight: '1' }],
  });
  const back = page();
  expect(back).toContain('value="Corner Bakery"');
  expect(back).toContain(`value="0x${'33'.repeat(20)}"`);
  expect(page(`0x${'44'.repeat(20)}`)).not.toContain('Corner Bakery');
  useApp.getState().lockAll();
  expect(page()).not.toContain('Corner Bakery');
});

test('a founder who can decide alone is told so before anybody signs, and is not refused', () => {
  const form = (quorum: string) => {
    useApp.getState().keepFormationDraft({
      network: 'Testnet', signerId: me, name: 'Corner Bakery', quorum, approval: null,
      directors: [{ address: me, weight: '1' }, { address: `0x${'33'.repeat(20)}`, weight: '1' }],
    });
    return page();
  };
  const alone = form('1');
  expect(alone).toContain('Raise the votes needed if every payment should have a second signature.');
  expect(alone).toContain('data-testid="formation-request"');
  expect(form('2')).not.toContain('formation-sole-control');
  useApp.getState().keepFormationDraft(null);
});

test('a paid registration is named until the network confirms it', () => {
  const pending = {
    status: 'pending', request: { intentId: '0x0a', entities: [{ name: 'Corner Bakery' }] },
  } as unknown as PendingNumberedRegistration;
  expect(renderToStaticMarkup(<RegistrationsUnderWay records={[pending]} />)).toContain('Corner Bakery');
  expect(renderToStaticMarkup(<RegistrationsUnderWay records={[]} />)).toBe('');
});
