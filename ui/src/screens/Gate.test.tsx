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
  expect(choice.slice(0, choice.indexOf('<textarea'))).toMatch(/aria-pressed="false">Passphrase<.*aria-pressed="true">Recovery phrase</);
});

test('an old backup says what comes back, and the wallet still opens with its keys', async () => {
  const { CopyChoice } = await import('../components/gate/CopyChoice');
  const page = renderToStaticMarkup(<CopyChoice copies={[]} doubt={null} beforeReset answer={() => {}} onBack={() => {}} />);
  expect(page).toContain('This backup was made before the reset of the test network. Your keys can be restored, the balances in it cannot.');
  expect(page).toContain('Open with my keys</button>');
  expect(page).not.toMatch(/Restore|empty wallet|RECOVERY_/);
});

test('an open form is a step of the history, so a reload comes back to it', async () => {
  expect(await gateAt(null)).toContain('Restore a wallet</button>');
  expect(await gateAt({ gate: 'import' })).toContain('<textarea');
  expect(await gateAt({ gate: 'create' })).toContain('data-testid="create-wallet"');
  // The questions of a setup belong to work that the reload has ended.
  for (const state of [{ gate: 'setup' }, { gate: 'elsewhere' }, 'text']) expect(await gateAt(state)).toContain('Restore a wallet</button>');
  // A wallet that opened from this form is what the reload goes on with.
  expect(await gateAt({ gate: 'create' }, 'saved')).toContain('Restore a wallet</button>');
  expect(await gateAt({ gate: 'create' })).toContain('data-testid="create-wallet"');
});
