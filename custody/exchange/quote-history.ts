import type { Database } from 'bun:sqlite';

const BATCH = 2_000;

/**
 * Forgets quotes of one maker that ended without a single fill: the order and its two ledger rows, the reservation and
 * its return, which cancel each other. `reconcile.ts` proves every balance without them. A maker that follows a price
 * leaves about a million such orders a day. What stays:
 * - every order with a fill, every order without a lease (a person's order) and every order of another account;
 * - every quote whose lease still runs, because a batch that is sent again is recognised by its client ids. After the
 *   lease the same batch is refused as expired;
 * - the newest ledger row of a market with its order. Every process recognises a changed book by that row, and SQLite
 *   gives the number of a deleted last row out again.
 */
export function forgetQuotes(db: Database, owner: string, now: number): void {
  const ended = db
    .query<{ id: string }, [string, number]>(
      `SELECT id FROM exchange_orders o
        WHERE owner=? AND expires_at<=? AND status IN ('cancelled','expired') AND remaining=amount
          AND expires_at IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM exchange_ledger l WHERE l.order_id=o.id
              AND l.seq=(SELECT MAX(seq) FROM exchange_ledger m WHERE m.market=o.market))
        LIMIT ${BATCH}`,
    )
    .all(owner, now);
  if (!ended.length) return;
  const ids = JSON.stringify(ended.map(row => row.id));
  const orders = db.run('DELETE FROM exchange_orders WHERE id IN (SELECT value FROM json_each(?))', [ids]);
  const rows = db.run(
    'DELETE FROM exchange_ledger WHERE trade_id IS NULL AND order_id IN (SELECT value FROM json_each(?))',
    [ids],
  );
  if (orders.changes !== ended.length || rows.changes !== ended.length * 2) {
    throw new Error(
      `QUOTE_HISTORY_MISMATCH:${owner}:ended=${ended.length}:orders=${orders.changes}:rows=${rows.changes}`,
    );
  }
}
