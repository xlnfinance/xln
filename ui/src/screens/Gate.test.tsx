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
const gateAt = async (state: unknown): Promise<string> => {
  const { Gate } = await import('./Gate');
  return renderToStaticMarkup(<MemoryRouter initialEntries={[{ pathname: '/', state }]}><Gate /></MemoryRouter>);
};

test('an open form is a step of the history, so a reload comes back to it', async () => {
  expect(await gateAt(null)).toContain('Restore a wallet</button>');
  expect(await gateAt({ gate: 'import' })).toContain('<textarea');
  expect(await gateAt({ gate: 'create' })).toContain('data-testid="create-wallet"');
  // The questions of a setup belong to work that the reload has ended.
  for (const state of [{ gate: 'setup' }, { gate: 'elsewhere' }, 'text']) expect(await gateAt(state)).toContain('Restore a wallet</button>');
});
