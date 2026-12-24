import { expect, test } from 'bun:test';
import published from '../../../jurisdictions/jurisdictions.json';
import { decodeNetworkCatalog } from './network-catalog';
import { networkChoices } from './network-choice';

const logo = { back: '#0b0b0d', shapes: [{ d: 'M9.4 11h13.2', stroke: '#ffffff', width: 2.7 }] };
const entry = (index: number) => ({ name: `Network ${index}`, chainId: 1_000 + index, currency: 'COIN', logo });

test('the name, the coin, the state and the sign of a network come from its entry', () => {
  const networks = decodeNetworkCatalog({ one: entry(1), two: { ...entry(2), logo: undefined } }, new Set(['one']));
  expect(networks.get('Network 1')).toEqual({ name: 'Network 1', chainId: 1_001, currency: 'COIN', open: true, logo });
  expect(networks.get('Network 2')).toEqual({ name: 'Network 2', chainId: 1_002, currency: 'COIN', open: false });
  // Every network that we publish has its own drawing.
  for (const network of decodeNetworkCatalog(published.jurisdictions, new Set()).values()) expect(network.logo).toBeDefined();
});

test('an entry that could show something else than a drawing is refused', () => {
  const refused = (change: object): (() => unknown) => () => decodeNetworkCatalog({ one: { ...entry(1), ...change } }, new Set());
  expect(refused({ logo: 'https://example.com/logo.svg' })).toThrow('NETWORK_INVALID:one:logo');
  expect(refused({ logo: { ...logo, back: 'url(https://example.com/a.png)' } })).toThrow('_BACK');
  expect(refused({ logo: { ...logo, shapes: [{ d: 'M0 0"/><script>' }] } })).toThrow('_PATH');
  expect(refused({ logo: { ...logo, href: 'x' } })).toThrow('_FIELDS');
  expect(refused({ logo: { ...logo, shapes: Array.from({ length: 9 }, () => ({ d: 'M0 0' })) } })).toThrow('_SHAPES');
  expect(refused({ currency: '' })).toThrow('currency');
  expect(refused({ chainId: '1' })).toThrow('chainId');
  expect(() => decodeNetworkCatalog({ one: entry(1), two: entry(1) }, new Set())).toThrow('NETWORK_NAME_TAKEN_TWICE');
});

test('a thousand networks are read and put in order at once, the own ones first', () => {
  const all = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`n${index}`, entry(index)]));
  const started = performance.now();
  const networks = decodeNetworkCatalog(all, new Set(Object.keys(all).slice(0, 900)));
  const mine = [700, 3].map(index => ({ entityId: `me${index}`, jurisdiction: `Network ${index}`, label: 'me', isHub: false, height: 1, signerId: 'me' }));
  const rows = networkChoices({ connected: [], published: networks.values(), entities: mine, activeEntityId: 'me700', isCompany: () => false });
  expect(performance.now() - started).toBeLessThan(250);
  expect(rows).toHaveLength(1_000);
  expect(rows.slice(0, 3).map(row => row.state)).toEqual(['wallet', 'wallet', 'none']);
  expect(rows.filter(row => row.state === 'closed')).toHaveLength(100);
  expect(rows.at(-1)?.state).toBe('closed');
});
