import type { Movement } from './movement-projection';

/**
 * Who this person paid last, newest first. A record that names only the next hop says nothing about the payee,
 * so it is left out rather than offered as one.
 */
export function recentPayees(movements: readonly Movement[], limit = 4): string[] {
  const ids = movements
    .filter(movement => movement.kind === 'payment' && movement.direction === 'out' && !movement.hopOnly)
    .flatMap(movement => movement.counterpartyId ? [movement.counterpartyId] : []);
  return [...new Set(ids)].slice(0, limit);
}
