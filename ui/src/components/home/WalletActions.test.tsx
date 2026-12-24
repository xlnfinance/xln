import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { parseSkin, type WalletSkin } from '@xln/frontend/lib/wallet-shells/skin';
import { CrossSwapShortcut, WalletActions } from './WalletActions';

test('reordering shortcuts keeps Pay and Swap locked while syncing and preserves Add money', () => {
  const actions = ['manage', 'swap', 'lend', 'move', 'receive', 'pay'];
  const skin = parseSkin(JSON.stringify({ version: 1, name: 'Reverse', layout: 'rows', accent: 'iris', actions }));
  const render = (skin: WalletSkin | null, blocked: boolean) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <WalletActions skin={skin} blocked={blocked}>
          <button data-testid="home-add-money">Add money</button>
        </WalletActions>
      </MemoryRouter>,
    );
  for (const selected of [skin, null]) {
    const order = selected?.actions ?? ['pay', 'receive', 'swap', 'move', 'lend'];
    const buttons = render(selected, true).match(/<button\b[^>]*>/g) ?? [];
    expect(buttons.map(tag => /data-testid="home-([^"]+)"/.exec(tag)?.[1])).toEqual([...order, 'add-money']);
    expect(buttons.filter(tag => tag.includes('disabled'))).toHaveLength(2);
    for (const id of ['pay', 'swap']) {
      expect(buttons.find(tag => tag.includes(`home-${id}`))).toContain('disabled');
    }
    expect(render(selected, false)).not.toContain('disabled');
  }
});

test('the shortcut to a swap between networks waits for the wallet like Pay and Swap', () => {
  const render = (blocked: boolean) =>
    renderToStaticMarkup(<MemoryRouter><CrossSwapShortcut blocked={blocked} /></MemoryRouter>);
  expect(render(false)).toContain('Swap across networks');
  expect(render(false)).not.toContain('disabled');
  expect(render(true)).toContain('disabled');
});
