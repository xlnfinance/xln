import type { Database } from 'bun:sqlite';
import {
  applyCommand,
  createBook,
  materializeCommittedRemainder,
  type BookState,
  type OrderCmd,
} from '../../core/books/swap/core';
import { commitBookOverlay } from '../../core/books/swap/book-overlay';
import { MARKETS, type Market } from '../bridge/markets';
import type { OrderRow } from './exchange-model';

function initExchangeSchema(db: Database) {
  // Check table presence, create schema, seed fresh markets, and record the sentinel
  // inside ONE immediate transaction so crashes or concurrent process boots never observe
  // half-initialized empty tables.
  db.transaction(() => {
    const hadAnyExchangeTable = Boolean(
      db.query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('exchange_meta','exchange_markets','exchange_orders','exchange_trades','exchange_ledger') LIMIT 1",
      ).get(),
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS exchange_meta (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS exchange_markets (
        market TEXT PRIMARY KEY, grid TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS exchange_orders (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, client_id TEXT NOT NULL,
        market TEXT NOT NULL, side TEXT NOT NULL CHECK(side IN ('buy','sell')),
        tif TEXT NOT NULL CHECK(tif IN ('GTC','FOK')), post_only INTEGER NOT NULL,
        amount TEXT NOT NULL, remaining TEXT NOT NULL, price TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open','filled','cancelled','expired')),
        created_at INTEGER NOT NULL, expires_at INTEGER,
        UNIQUE(owner, client_id)
      );
      CREATE INDEX IF NOT EXISTS exchange_open ON exchange_orders(market, seq) WHERE status='open';
      CREATE INDEX IF NOT EXISTS exchange_owner ON exchange_orders(owner, seq);
      CREATE INDEX IF NOT EXISTS exchange_live_orders ON exchange_orders(owner, seq) WHERE status='open';
      CREATE INDEX IF NOT EXISTS exchange_leases ON exchange_orders(expires_at) WHERE status='open' AND expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS exchange_ended_quotes ON exchange_orders(owner, expires_at)
        WHERE status IN ('cancelled','expired') AND remaining=amount AND expires_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS exchange_trades (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, market TEXT NOT NULL,
        maker TEXT NOT NULL, maker_id TEXT NOT NULL, taker TEXT NOT NULL, taker_id TEXT NOT NULL,
        side TEXT NOT NULL, price TEXT NOT NULL, amount TEXT NOT NULL, fee TEXT NOT NULL,
        fee_bps INTEGER NOT NULL, created_at INTEGER NOT NULL, CHECK(maker<>taker)
      );
      CREATE INDEX IF NOT EXISTS exchange_recent ON exchange_trades(market, seq);
      CREATE INDEX IF NOT EXISTS exchange_maker ON exchange_trades(maker, seq);
      CREATE INDEX IF NOT EXISTS exchange_taker ON exchange_trades(taker, seq);
      CREATE INDEX IF NOT EXISTS exchange_taken ON exchange_trades(taker_id);
      CREATE TABLE IF NOT EXISTS exchange_ledger (
        seq INTEGER PRIMARY KEY, market TEXT NOT NULL, owner TEXT NOT NULL, token_id INTEGER NOT NULL,
        order_id TEXT NOT NULL, trade_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
        available_delta TEXT NOT NULL, held_delta TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS exchange_version ON exchange_ledger(market, seq);
      CREATE INDEX IF NOT EXISTS exchange_ledger_order ON exchange_ledger(order_id);
    `);
    const seeded = Boolean(db.query('SELECT 1 FROM exchange_meta WHERE key=?').get('markets_seeded'));
    const countOf = (table: string): number =>
      db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count;
    const isFreshExchange = !hadAnyExchangeTable
      && !seeded
      && countOf('exchange_markets') === 0
      && countOf('exchange_orders') === 0
      && countOf('exchange_trades') === 0
      && countOf('exchange_ledger') === 0;
    // A persisted lot or token must never be reinterpreted under a new grid.
    for (const { id, base, quote, tick, lot } of MARKETS) {
      if (tick <= 0n || lot <= 0n || (lot * tick) % 10n ** BigInt(base.decimals) !== 0n) {
        throw new Error('Invalid market grid: ' + id);
      }
      const grid = [
        base.tokenId,
        base.network,
        base.decimals,
        quote.tokenId,
        quote.network,
        quote.decimals,
        tick,
        lot,
      ].join('|');
      if (isFreshExchange) {
        db.query('INSERT OR IGNORE INTO exchange_markets(market,grid) VALUES(?,?)').run(id, grid);
      }
      const row = db.query<{ grid: string }, [string]>('SELECT grid FROM exchange_markets WHERE market=?').get(id);
      if (!row) {
        throw new Error('EXCHANGE_MARKET_MISSING: ' + id);
      }
      if (row.grid !== grid) {
        throw new Error('Stored market grid mismatch: ' + id);
      }
    }
    db.query('INSERT OR IGNORE INTO exchange_meta(key, value) VALUES(?, ?)').run('markets_seeded', '1');
  }).immediate();
}

function hydrate(db: Database, market: Market) {
  let state = createBook({ bucketWidthTicks: 1n, maxOrders: Number.MAX_SAFE_INTEGER, stpPolicy: 1 });
  // A restart must preserve priority across equal prices and partial fills. No
  // matching, charging or creation of ledger entries is performed during replay.
  const rows = db.query<OrderRow, [string]>(
    "SELECT * FROM exchange_orders WHERE market=? AND status='open' ORDER BY seq",
  );
  for (const row of rows.iterate(market.id)) {
    const price = BigInt(row.price);
    const amount = BigInt(row.remaining);
    if (price % market.tick || amount % market.lot || amount > BigInt(row.amount)) {
      throw new Error('Invalid persisted order: ' + row.id);
    }
    state = commitBookOverlay(
      materializeCommittedRemainder(state, {
        ownerId: row.owner,
        orderId: row.id,
        side: row.side === 'buy' ? 0 : 1,
        priceTicks: price / market.tick,
        qtyLots: amount / market.lot,
      }),
    );
  }
  return state;
}

type Snapshot = { state: BookState; version: number };

export class Books {
  private readonly staged = new Map<string, BookState>();

  constructor(
    private readonly db: Database,
    private readonly cache: ReadonlyMap<string, Snapshot>,
  ) {}

  private version(market: string): number {
    return (
      this.db
        .query<{ seq: number }, [string]>('SELECT seq FROM exchange_ledger WHERE market=? ORDER BY seq DESC LIMIT 1')
        .get(market)?.seq ?? 0
    );
  }

  read(market: Market): BookState {
    const current = this.staged.get(market.id);
    if (current) return current;
    const cached = this.cache.get(market.id);
    const state = cached && cached.version === this.version(market.id) ? cached.state : hydrate(this.db, market);
    this.staged.set(market.id, state);
    return state;
  }

  apply(market: Market, command: OrderCmd) {
    const { state, events } = applyCommand(this.read(market), command);
    const rejection = events.find(event => event.type === 'REJECT');
    // STP may follow tentative matches. Reject the entire incoming order.
    if (rejection) throw new Error(rejection.reason);
    this.staged.set(market.id, commitBookOverlay(state));
    return events;
  }

  snapshots(): Map<string, Snapshot> {
    const updates = new Map<string, Snapshot>();
    for (const [id, state] of this.staged) updates.set(id, { state, version: this.version(id) });
    return updates;
  }
}

// Each process keeps immutable book roots, with a version keyed by its last
// ledger entry. A competing process invalidates only the markets it touched.
export class ExchangeTransactions {
  private readonly cache = new Map<string, Snapshot>();
  private pending: Map<string, Snapshot> | null = null;
  constructor(private readonly db: Database) {
    initExchangeSchema(db);
  }

  private record(updates: Map<string, Snapshot>, nested: boolean) {
    const target = nested ? this.pending : this.cache;
    if (!target) return;
    for (const [id, snapshot] of updates) target.set(id, snapshot);
  }

  /** One consistent snapshot. Public readers never take the writer lock, so they cannot delay a trade. */
  read<T>(work: (books: Books) => T): T {
    const nested = this.db.inTransaction;
    const { result, updates } = this.db
      .transaction(() => {
        const books = new Books(this.db, this.cache);
        const result = work(books);
        return { result, updates: books.snapshots() };
      })
      .deferred();
    this.record(updates, nested);
    return result;
  }

  run<T>(work: (books: Books, now: number) => T): T {
    const nested = this.db.inTransaction;
    const { result, updates } = this.db
      .transaction(() => {
        const books = new Books(this.db, this.cache);
        const result = work(books, Date.now());
        return { result, updates: books.snapshots() };
      })
      .immediate();
    // A savepoint release is not a durable commit. Keep its changes private
    // unless an owning outer transaction publishes them after its commit.
    this.record(updates, nested);
    return result;
  }

  /** Runs a multi-step writer transaction and publishes nested book snapshots only after durable commit. */
  runOuter<T>(work: () => T): T {
    if (this.db.inTransaction) return this.db.transaction(work).immediate();
    const staged = new Map<string, Snapshot>();
    this.pending = staged;
    try {
      const result = this.db.transaction(work).immediate();
      for (const [id, snapshot] of staged) this.cache.set(id, snapshot);
      return result;
    } finally {
      this.pending = null;
    }
  }
}
