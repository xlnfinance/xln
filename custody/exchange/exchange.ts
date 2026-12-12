import type { Database } from 'bun:sqlite';
import { getBookSideLevels } from '../../core/books/swap/core';
import { type Books, ExchangeTransactions } from './exchange-books';
import {
  FEE_ACCOUNT,
  fillView,
  orderView,
  prepare,
  reservation,
  tradeView,
  type Fill,
  type Order,
  type OrderInput,
  type OrderRow,
  type Prepared,
  type TradeRow,
} from './exchange-model';
import { Settlement } from './exchange-settlement';
import { getAsset, getMarket, units } from '../bridge/markets';

export { FEE_ACCOUNT, TAKER_BPS, type Fill, type Order, type OrderInput } from './exchange-model';

function requireTrader(userId: string) {
  if (!userId || typeof userId !== 'string' || userId === FEE_ACCOUNT) throw new Error('Invalid trading account');
}

function release(books: Books, ledger: Settlement, row: OrderRow, status: 'cancelled' | 'expired') {
  const market = getMarket(row.market);
  books.apply(market, { kind: 1, orderId: row.id, ownerId: row.owner });
  ledger.release(row, market, status);
}

function admit(books: Books, ledger: Settlement, userId: string, command: Prepared, now: number): Order {
  const { market, amount, price, input, expiry } = command;
  if (expiry !== null && expiry <= now) throw new Error('Quote lease expired');
  const id = crypto.randomUUID();
  const events = books.apply(market, {
    kind: 0,
    ownerId: userId,
    orderId: id,
    side: input.side === 'buy' ? 0 : 1,
    tif: input.timeInForce === 'FOK' ? 2 : 0,
    postOnly: input.postOnly,
    qtyLots: amount / market.lot,
    priceTicks: price / market.tick,
  });
  const row: OrderRow = {
    id,
    owner: userId,
    client_id: input.clientOrderId,
    market: market.id,
    side: input.side,
    tif: input.timeInForce,
    post_only: Number(input.postOnly),
    price: price.toString(),
    amount: amount.toString(),
    remaining: amount.toString(),
    status: 'open',
    created_at: now,
    expires_at: expiry,
  };
  ledger.reserve(row, market);
  ledger.settle(market, row, events);
  const resting = books.read(market).orders.get(id)?.qtyLots ?? 0n;
  if (resting * market.lot !== BigInt(row.remaining)) throw new Error('Exchange order remainder mismatch');
  return orderView(row);
}

function heldBalances(open: OrderRow[]): Record<string, string> {
  const totals = new Map<string, bigint>();
  for (const row of open) {
    const { asset, atoms } = reservation(getMarket(row.market), row.side, BigInt(row.remaining), BigInt(row.price));
    const previous = totals.get(asset.symbol) ?? 0n;
    totals.set(asset.symbol, previous + atoms);
  }
  return Object.fromEntries([...totals].map(([symbol, value]) => [symbol, units(value, getAsset(symbol))]));
}

/** SQLite owns orders, reservations and trades. The only in-memory projection
 * is the canonical XLN price/time book, rebuilt from committed open orders. */
export class Exchange {
  private readonly tx: ExchangeTransactions;

  constructor(private readonly db: Database) {
    this.tx = new ExchangeTransactions(db);
    this.expire();
  }

  private open(userId: string): OrderRow[] {
    return this.db
      .query<OrderRow, [string]>("SELECT * FROM exchange_orders WHERE owner=? AND status='open' ORDER BY seq DESC")
      .all(userId);
  }

  private expireIn(books: Books, now: number) {
    const due = this.db
      .query<OrderRow, [number]>(
        "SELECT * FROM exchange_orders WHERE status='open' AND expires_at <= ? ORDER BY expires_at,seq",
      )
      .all(now);
    const ledger = new Settlement(this.db, now);
    for (const row of due) release(books, ledger, row, 'expired');
    return due.length;
  }

  expire(now?: number): number {
    if (now !== undefined && !Number.isSafeInteger(now)) throw new Error('Invalid exchange clock');
    return this.tx.run((books, clock) => this.expireIn(books, now ?? clock));
  }

  private replay(owner: string, command: Prepared): Order | null {
    const { market, amount, price, input, expiry } = command;
    const row = this.db
      .query<OrderRow, [string, string]>('SELECT * FROM exchange_orders WHERE owner=? AND client_id=?')
      .get(owner, input.clientOrderId);
    if (!row) return null;
    if (
      row.market !== market.id ||
      row.side !== input.side ||
      row.price !== price.toString() ||
      row.amount !== amount.toString() ||
      row.tif !== input.timeInForce ||
      Boolean(row.post_only) !== input.postOnly ||
      (row.expires_at === null) !== (expiry === null)
    ) {
      throw new Error('clientOrderId already used with different parameters');
    }
    return orderView(row);
  }

  place(userId: string, input: OrderInput, expiresAt?: number): Order {
    requireTrader(userId);
    const command = prepare(input, expiresAt);
    return this.tx.run((books, now) => {
      this.expireIn(books, now);
      return this.replay(userId, command) ?? admit(books, new Settlement(this.db, now), userId, command, now);
    });
  }

  cancel(userId: string, id: string): Order {
    requireTrader(userId);
    return this.tx.run((books, now) => {
      this.expireIn(books, now);
      const row = this.db
        .query<OrderRow, [string, string]>('SELECT * FROM exchange_orders WHERE id=? AND owner=?')
        .get(id, userId);
      if (!row) throw new Error('Order not found');
      if (row.status === 'open') release(books, new Settlement(this.db, now), row, 'cancelled');
      return orderView(row);
    });
  }

  /** Replace all quotes of a dedicated maker atomically. A retry of an old
   * batch never cancels its successor and never extends the original lease. */
  replaceQuotes(
    userId: string,
    quotes: readonly OrderInput[],
    expiresAt: number,
    scope?: ReadonlySet<string>,
  ): Order[] {
    requireTrader(userId);
    if (!Number.isSafeInteger(expiresAt)) throw new Error('Quote lease required');
    const commands = quotes.map(quote => prepare(quote, expiresAt));
    if (scope && commands.some(c => !scope.has(c.market.id))) throw new Error('Quote outside replacement markets');
    if (new Set(commands.map(c => c.input.clientOrderId)).size !== quotes.length) {
      throw new Error('Duplicate clientOrderId in quote batch');
    }
    return this.tx.run((books, now) => {
      this.expireIn(books, now);
      const previous = commands.map(c => this.replay(userId, c)).filter((row): row is Order => row !== null);
      if (previous.length === commands.length && previous.length) return previous;
      if (previous.length) throw new Error('Quote batch mixes old and new clientOrderIds');
      const ledger = new Settlement(this.db, now);
      for (const row of this.open(userId)) {
        if (row.expires_at === null || (scope && !scope.has(row.market))) continue;
        if (quotes.length && row.expires_at > expiresAt) throw new Error('Stale quote lease');
        release(books, ledger, row, 'cancelled');
      }
      return commands.map(c => admit(books, ledger, userId, c, now));
    });
  }

  /** The lease belongs to the maker process, independently of the immutable
   * order parameters. Renewing unchanged quotes preserves price/time priority. */
  renewQuotes(userId: string, expiresAt: number): number {
    requireTrader(userId);
    return this.tx.run((books, now) => {
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('Invalid quote lease');
      this.expireIn(books, now);
      return this.db
        .query("UPDATE exchange_orders SET expires_at=? WHERE owner=? AND status='open' AND expires_at IS NOT NULL")
        .run(expiresAt, userId).changes;
    });
  }

  book(marketId: string) {
    const market = getMarket(marketId);
    return this.tx.run((books, now) => {
      this.expireIn(books, now);
      const state = books.read(market);
      const levels = (side: 0 | 1) =>
        getBookSideLevels(state, side, 60).map(level => ({
          price: units(level.priceTicks * market.tick, market.quote),
          amount: units(level.qtyLots * market.lot, market.base),
        }));
      const trades = this.db
        .query<TradeRow, [string]>('SELECT * FROM exchange_trades WHERE market=? ORDER BY seq DESC LIMIT 50')
        .all(market.id);
      return { bids: levels(0), asks: levels(1), trades: trades.map(tradeView) };
    });
  }

  account(userId: string): { orders: Order[]; fills: Fill[]; held: Record<string, string> } {
    return this.tx.run((books, now) => {
      this.expireIn(books, now);
      const open = this.open(userId);
      const history = this.db
        .query<OrderRow, [string]>(
          "SELECT * FROM exchange_orders WHERE owner=? AND status<>'open' ORDER BY seq DESC LIMIT 50",
        )
        .all(userId);
      const trades = this.db
        .query<TradeRow, [string, string]>(
          'SELECT * FROM exchange_trades WHERE maker=? OR taker=? ORDER BY seq DESC LIMIT 100',
        )
        .all(userId, userId);
      return {
        orders: [...open, ...history].map(orderView),
        fills: trades.map(row => fillView(row, userId)),
        held: heldBalances(open),
      };
    });
  }
}
