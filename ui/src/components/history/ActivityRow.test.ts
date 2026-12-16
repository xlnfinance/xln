import { expect, test } from 'bun:test';
import type { Movement } from '../../runtime/financial/movements';

// The row imports the app store, which reads its settings from the browser when it loads.
Object.assign(globalThis, {
  __XLN_UI_DIAGNOSTICS__: false,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  document: { documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } } },
});
const { movementParty } = await import('./ActivityRow');

const id = '0x478e441ed6cdfba5cc5e124330b6e69bafa51d767723dfee5eebe137d6f1d199';
const paid = (over: Partial<Movement>): Movement => ({ kind: 'payment', direction: 'out', counterpartyId: id, ...over }) as Movement;

test('a payment row shows the id beside a name the other side chose', () => {
  expect(movementParty(paid({}), new Map([[id, 'friendbob']]))).toBe('To friendbob · 0x478e…d199');
  expect(movementParty(paid({ direction: 'in' }), new Map([[id, 'Store…B']]))).toBe('From Store…B · 0x478e…d199');
  expect(movementParty(paid({ hopOnly: true }), new Map([[id, 'H1']]))).toBe('Through H1 · 0x478e…d199');
  expect(movementParty(paid({}), new Map())).toBe('To 0x478e44…d199');
  expect(movementParty(paid({ kind: 'swap' }), new Map([[id, 'H1']]))).toBe('H1');
});
