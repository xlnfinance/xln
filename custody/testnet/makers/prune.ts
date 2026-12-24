import type { Database } from 'bun:sqlite';

const KEEP = 3_600_000;
const BATCH = 2_000;

/**
 * Forgets quotes of our own test maker that ended without a single fill. Such an order has exactly two ledger rows,
 * the reservation and its return, and they cancel each other. The ledger still proves every balance without them
 * (`reconcile.ts`). Orders of anybody else, manual orders and every order that traded stay for ever.
 */
export class QuoteHistory {
  constructor(private readonly db: Database) {
    // Only this service looks ledger rows up by their order.
    db.exec('CREATE INDEX IF NOT EXISTS exchange_ledger_order ON exchange_ledger(order_id)');
  }

  prune(owner: string, now = Date.now()): number {
    return this.db
      .transaction(() => {
        // Every process recognises a changed book by the newest ledger row of its market, and SQLite gives a deleted
        // last number out again. So the newest row of a market never goes, and neither does its order.
        const ids = JSON.stringify(
          this.db
            .query<{ id: string }, [string, number, number]>(
              `SELECT id FROM exchange_orders o
                WHERE owner=? AND status IN ('cancelled','expired') AND remaining=amount AND expires_at IS NOT NULL
                  AND created_at<? AND NOT EXISTS (
                    SELECT 1 FROM exchange_ledger l WHERE l.order_id=o.id AND (l.created_at>=? OR
                      l.seq=(SELECT MAX(seq) FROM exchange_ledger m WHERE m.market=l.market)))
                ORDER BY seq LIMIT ${BATCH}`,
            )
            .all(owner, now - KEEP, now - KEEP)
            .map(row => row.id),
        );
        const orders = this.db.run('DELETE FROM exchange_orders WHERE id IN (SELECT value FROM json_each(?))', [ids]);
        const rows = this.db.run(
          `DELETE FROM exchange_ledger WHERE trade_id IS NULL AND order_id IN (SELECT value FROM json_each(?))`,
          [ids],
        );
        if (rows.changes !== orders.changes * 2) throw new Error('QUOTE_HISTORY_MISMATCH');
        return orders.changes;
      })
      .immediate();
  }
}
