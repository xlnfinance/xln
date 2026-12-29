import { expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { Movement } from './movements';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const { useApp } = await import('../store');
useApp.setState({ tokenCatalog: [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }] });
const { NO_FILTERS, dayTitle, matches, readFilters, timeRange, writeFilters } = await import('./activity-filters');

const HUB = `0x${'a1'.repeat(32)}`;
const row = (over: Partial<Movement>): Movement => ({
  id: 'x', kind: 'payment', direction: 'in', counterpartyId: HUB, viaId: null, tokenId: 1, amount: 25_000_000n, technical: false, tone: 'settled', state: 'settled', ...over,
}) as Movement;

test('the plain list keeps the plain address, and every filter survives the address', () => {
  expect(writeFilters(NO_FILTERS).toString()).toBe('');
  const all = { q: 'coffee & cake', time: 'own', from: '2026-12-01', until: '2026-12-24', account: HUB, token: '1', kind: 'sent', state: 'failed', min: '5', max: '10.5' } as const;
  expect(readFilters(new URLSearchParams(writeFilters(all).toString()))).toEqual(all);
});

test('an address with something else in it is no filter', () => {
  expect(readFilters(new URLSearchParams('time=never&from=x&account=H1&token=-1&kind=__proto__&state=1&min=1e9&max=NaN'))).toEqual(NO_FILTERS);
});

test('the presets begin at the start of a day, and an own range takes both of its days whole', () => {
  const now = new Date(2026, 11, 25, 1, 40);
  const at = (time: 'today' | 'week' | 'days30' | 'month' | 'year') => timeRange({ ...NO_FILTERS, time }, now).fromTimestamp;
  expect(at('today')).toBe(new Date(2026, 11, 25).getTime());
  expect(at('week')).toBe(new Date(2026, 11, 19).getTime());
  expect(at('days30')).toBe(new Date(2026, 10, 26).getTime());
  expect(at('month')).toBe(new Date(2026, 11, 1).getTime());
  expect(at('year')).toBe(new Date(2026, 0, 1).getTime());
  expect(timeRange(NO_FILTERS, now)).toEqual({});
  expect(timeRange({ time: 'own', from: '2026-12-24', until: '2026-12-24' }, now)).toEqual({
    fromTimestamp: new Date(2026, 11, 24).getTime(), toTimestamp: new Date(2026, 11, 25).getTime() - 1,
  });
});

test('the filters work together', () => {
  const has = (movement: Movement, filters: Partial<typeof NO_FILTERS>) => matches(movement, { ...NO_FILTERS, ...filters });
  expect(has(row({}), {})).toBe(true);
  expect(has(row({}), { kind: 'received', account: HUB, token: '1', state: 'done', min: '25', max: '25' })).toBe(true);
  expect(has(row({}), { kind: 'sent' })).toBe(false);
  expect(has(row({}), { account: `0x${'b2'.repeat(32)}` })).toBe(false);
  expect(has(row({ counterpartyId: null, viaId: HUB }), { account: HUB })).toBe(true);
  expect(has(row({ kind: 'swap', quoteTokenId: 2 }), { token: '2' })).toBe(true);
  expect(has(row({}), { max: '24.99' })).toBe(false);
  expect(has(row({ amount: null }), { min: '0' })).toBe(false);
  // Protocol records stand in their own list and in no other.
  expect(has(row({ technical: true }), {})).toBe(false);
  expect(has(row({ technical: true }), { kind: 'technical' })).toBe(true);
  expect(has(row({ kind: 'onchain', tone: 'pending', state: 'not sent yet' }), { state: 'batch' })).toBe(true);
  expect(has(row({ kind: 'onchain', tone: 'inflight', state: 'confirming' }), { state: 'open' })).toBe(true);
  expect(has(row({ kind: 'swap', tone: 'neutral', state: 'placed' }), { state: 'open' })).toBe(true);
  expect(has(row({ tone: 'failed' }), { state: 'failed' })).toBe(true);
  // Unknown withdrawal status must never match "Done", "Waits in J-batch", "Open", or "Failed".
  const unknown = row({ kind: 'onchain', tone: 'neutral', state: 'state not known here' });
  expect(has(unknown, { state: 'all' })).toBe(true);
  expect(has(unknown, { state: 'done' })).toBe(false);
  expect(has(unknown, { state: 'batch' })).toBe(false);
  expect(has(unknown, { state: 'open' })).toBe(false);
  expect(has(unknown, { state: 'failed' })).toBe(false);
});

test('the days read as Today, Yesterday and then by their date', () => {
  const now = new Date(2026, 11, 25, 1, 40);
  expect(dayTitle(new Date(2026, 11, 25, 0, 1).getTime(), now)).toBe('Today');
  expect(dayTitle(new Date(2026, 11, 24, 23, 59).getTime(), now)).toBe('Yesterday');
  expect(dayTitle(new Date(2026, 11, 22).getTime(), now)).toBe('December 22');
  expect(dayTitle(new Date(2025, 11, 22).getTime(), now)).toBe('December 22, 2025');
});
