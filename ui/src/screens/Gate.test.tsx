import { afterAll, beforeAll, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

const names = ['window', 'localStorage', 'sessionStorage'] as const;
const before = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
beforeAll(() => {
  const empty = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const values = { window: { location: new URL('https://wallet.test/') }, localStorage: empty, sessionStorage: empty };
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: values[name] });
});
afterAll(() => {
  for (const [name, descriptor] of before) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

/** The entrance as it opens at one step of the browser's history. */
const gateAt = async (state: unknown, wallet: string | null = null): Promise<string> => {
  const { Gate } = await import('./Gate');
  const { useApp } = await import('../runtime/store');
  useApp.setState({ activeVaultId: wallet });
  return renderToStaticMarkup(<MemoryRouter initialEntries={[{ pathname: '/', state }]}><Gate /></MemoryRouter>);
};

test('a person who comes back with a name and a passphrase finds that way under "Restore a wallet"', async () => {
  const [, choice = ''] = (await gateAt({ gate: 'import' })).split('aria-label="What opens your wallet"');
  expect(choice.slice(0, choice.indexOf('<textarea'))).toMatch(/aria-pressed="false">Brain Wallet<.*aria-pressed="true">Mnemonic</);
});

test('an old backup says what comes back, and the wallet still opens with its keys', async () => {
  const { CopyChoice } = await import('../components/gate/CopyChoice');
  const page = renderToStaticMarkup(<CopyChoice copies={[]} doubt={null} beforeReset answer={() => {}} onBack={() => {}} />);
  expect(page).toContain('This backup was made before the reset of the test network. Your keys can be restored, the balances in it cannot.');
  expect(page).toContain('Open with my keys</button>');
  expect(page).not.toMatch(/Restore|empty wallet|RECOVERY_/);
});

test('the first page is the form: a name, a passphrase, the Test level and one button', async () => {
  const page = await gateAt(null);
  expect(page).toMatch(/aria-label="Name".*aria-label="Passphrase".*data-testid="create-level"><b>Test<\/b> · 1 shard<.*data-testid="gate-submit"[^>]*>Open</);
  expect(page).toMatch(/<details[^>]*data-testid="gate-advanced"><summary>More</);
});

test('the ramp puts every level on its own step, and an exact number between them', async () => {
  const { levelPlace } = await import('../components/gate/WorkLevels');
  expect([1, 100, 1_000, 10_000, 100_000, 1_000_000].map(levelPlace)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
  expect(levelPlace(10)).toBeCloseTo(0.1);
  expect(levelPlace(4_000_000)).toBe(1);
});

test('an open form is a step of the history, so a reload comes back to it', async () => {
  expect(await gateAt(null)).toContain('data-testid="gate-advanced"');
  expect(await gateAt({ gate: 'import' })).toContain('<textarea');
  // The create form lives directly on landing now, so reloading { gate: 'create' } returns to landing without orphaned new-phrase state.
  const reloadedCreate = await gateAt({ gate: 'create' });
  expect(reloadedCreate).toContain('data-testid="gate-advanced"');
  expect(reloadedCreate).toContain('data-testid="create-wallet"');
  // The questions of a setup belong to work that the reload has ended.
  for (const state of [{ gate: 'setup' }, { gate: 'elsewhere' }, 'text']) expect(await gateAt(state)).toContain('data-testid="gate-advanced"');
  // A wallet that opened from this form is what the reload goes on with.
  const savedImport = await gateAt({ gate: 'import' }, 'saved');
  expect(savedImport).not.toContain('<textarea');
  expect(savedImport).toContain('data-testid="gate-advanced"');
});

test('remote wallet selection excludes known peers and rechecks ownership when reopening', async () => {
  const { ownedRemoteEntities } = await import('../runtime/entities');
  const runtimeId = '0x' + 'ab'.repeat(20);
  const signerId = '0x' + 'cd'.repeat(20);
  const local = { entityId: '0x' + '11'.repeat(32), label: 'Local', height: 3, runtimeId, signerId };
  const peer = { entityId: '0x' + '22'.repeat(32), label: 'Peer', height: 4, runtimeId: signerId };
  const next = { ...peer, runtimeId, signerId };
  const previous = { ...local, runtimeId: signerId };
  expect(ownedRemoteEntities([peer, local], runtimeId)).toEqual([local]);
  expect(ownedRemoteEntities([previous, next], runtimeId)).toEqual([next]);
  expect(ownedRemoteEntities([local, next], runtimeId)).toEqual([local, next]);
  expect(ownedRemoteEntities([peer, { ...local, signerId: ' ' }, { ...local, runtimeId: '' }], runtimeId)).toEqual([]);
  expect(ownedRemoteEntities([local], '')).toEqual([]);
});
