import { expect, test } from 'bun:test';
import gallery from '@xln/frontend/lib/wallet-shells/gallery.json';
import { parseSkin, SKIN_SIZE_LIMIT, type WalletSkin } from '@xln/frontend/lib/wallet-shells/skin';

const sample: WalletSkin = {
  version: 1,
  name: 'Morning',
  layout: 'tiles',
  accent: 'lagoon',
  actions: ['pay', 'receive', 'swap', 'move', 'lend', 'manage'],
};

test('gallery entries are valid, distinct and expose the complete set of wallet actions', () => {
  const skins = gallery.map(skin => parseSkin(JSON.stringify(skin)));
  expect(skins.length).toBeGreaterThan(0);
  expect(new Set(skins.map(skin => skin.name)).size).toBe(skins.length);
  for (const skin of skins) {
    expect([...skin.actions].sort()).toEqual(['lend', 'manage', 'move', 'pay', 'receive', 'swap']);
    expect(Object.isFrozen(skin.actions)).toBe(true);
    expect(parseSkin(JSON.stringify(skin))).toEqual(skin);
  }
});

test('a wallet skin only controls presentation, never labels, targets, calls or amounts', () => {
  const { actions } = sample;
  for (const change of [
    { version: 2 },
    { name: 'A\u202eB' },
    { name: 'X'.repeat(33) },
    { layout: 'overlay' },
    { accent: '#fff' },
    { script: '' },
    { css: '' },
    { href: '/pay' },
    { amount: 5 },
    { onInstall: 'pay' },
    { labels: { pay: 'Receive' } },
    { actions: actions.slice(1) },
    { actions: [...actions, 'swap'] },
    { actions: ['receive', ...actions.slice(1)] },
    { actions: ['constructor', ...actions.slice(1)] },
    { actions: [{ id: 'pay', route: '/swap' }, ...actions.slice(1)] },
  ])
    expect(() => parseSkin(JSON.stringify({ ...sample, ...change }))).toThrow();
  const json = JSON.stringify(sample);
  for (const raw of [
    'null',
    '[]',
    '{',
    '{"name":"other",' + json.slice(1),
    '{"__proto__":{},' + json.slice(1),
    ' '.repeat(SKIN_SIZE_LIMIT) + json,
  ])
    expect(() => parseSkin(raw)).toThrow();
  expect(parseSkin(JSON.stringify({ ...sample, name: 'Мой кошелёк' })).actions).toEqual(actions);
});

test('the published example imports unchanged', async () => {
  const guide = await Bun.file(new URL('../../../docs/wallet-skins.md', import.meta.url)).text();
  const example = guide.split('```json')[1]?.split('```')[0] ?? '';
  expect(parseSkin(example)).toEqual(JSON.parse(example));
});
