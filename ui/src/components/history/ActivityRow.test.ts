import { expect, test } from 'bun:test';
import { movementParty } from '../../runtime/format';

type Party = Parameters<typeof movementParty>[0];
const id = '0x478e441ed6cdfba5cc5e124330b6e69bafa51d767723dfee5eebe137d6f1d199';
const paid = (over: Partial<Party>): Party => ({
  kind: 'payment', direction: 'out', counterpartyId: id, hopOnly: false, ...over,
});

test('a payment row shows the id beside a name the other side chose', () => {
  expect(movementParty(paid({}), new Map([[id, 'friendbob']]))).toBe('To friendbob · 0x478e…d199');
  expect(movementParty(paid({ direction: 'in' }), new Map([[id, 'Store…B']]))).toBe('From Store…B · 0x478e…d199');
  expect(movementParty(paid({ hopOnly: true }), new Map([[id, 'H1']]))).toBe('Through H1 · 0x478e…d199');
  expect(movementParty(paid({}), new Map())).toBe('To 0x478e44…d199');
  expect(movementParty(paid({ kind: 'swap' }), new Map([[id, 'H1']]))).toBe('H1');
});

test('one word stands for everything that is finished, and what is not finished keeps its own', async () => {
  const { stateWord } = await import('./ActivityRow');
  for (const state of ['settled', 'filled', 'executed', 'done']) expect(stateWord({ tone: 'settled', state })).toBe('done');
  expect(stateWord({ tone: 'neutral', state: 'committed' })).toBe('done');
  for (const [tone, state] of [['neutral', 'placed'], ['neutral', 'closed'], ['failed', 'failed'], ['inflight', 'in flight']] as const) expect(stateWord({ tone, state })).toBe(state);
});
