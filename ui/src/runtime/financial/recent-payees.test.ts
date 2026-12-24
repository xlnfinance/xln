import { expect, test } from 'bun:test';
import type { Movement } from './movement-projection';
import { recentPayees } from './recent-payees';

const movement = (counterpartyId: string | null, more: Partial<Movement> = {}): Movement =>
  ({ kind: 'payment', direction: 'out', hopOnly: false, counterpartyId, ...more }) as Movement;

test('the suggestions under "Pay to" are the people paid last, never a hop, a sender or a hub that was not paid', () => {
  expect(recentPayees([])).toEqual([]);
  const rows = [
    movement('bob'), movement('hub', { hopOnly: true }), movement('eve', { direction: 'in' }),
    movement('swap', { kind: 'swap' }), movement('ann'), movement('bob'), movement(null),
  ];
  expect(recentPayees(rows)).toEqual(['bob', 'ann']);
  expect(recentPayees(rows, 1)).toEqual(['bob']);
});
