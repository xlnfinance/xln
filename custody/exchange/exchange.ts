import type { Database } from 'bun:sqlite';
import { getBookSideLevels } from '../../core/books/swap/core';
import { type Books, ExchangeTransactions } from './exchange-books';
import {
  FEE_ACCOUNT,
  QuoteRefused,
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
  notional,
} from './exchange-model';
import { Settlement } from './exchange-settlement';
import { forgetQuotes } from './quote-history';
import type { Listing } from '../bridge/listing';
import { getAsset, getMarket, units } from '../bridge/markets';

export { FEE_ACCOUNT, TAKER_BPS, type Fill, type Order, type OrderInput } from './exchange-model';

const MAX_OPEN_ORDERS = 200;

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
  if (expiry !== null && expiry <= now) throw new QuoteRefused('Quote lease expired');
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

  constructor(
    private readonly db: Database,
    private readonly listing: Listing,
  ) {
    this.tx = new ExchangeTransactions(db);
    this.sweep();
  }

  private open(userId: string): OrderRow[] {
    return this.db
      .query<OrderRow, [string]>("SELECT * FROM exchange_orders WHERE owner=? AND status='open' ORDER BY seq DESC")
      .all(userId);
  }

  /** Returns the reservations of expired quotes and of orders that a delisting has ended. */
  private closeEnded(books: Books, now: number) {
    const ledger = new Settlement(this.db, now);
    const expired = this.db
      .query<OrderRow, [number]>(
        "SELECT * FROM exchange_orders WHERE status='open' AND expires_at <= ? ORDER BY expires_at,seq",
      )
      .all(now);
    for (const row of expired) release(books, ledger, row, 'expired');
    const delisted = this.listing
      .takeDelisted(now)
      .flatMap(market =>
        this.db
          .query<OrderRow, [string]>("SELECT * FROM exchange_orders WHERE status='open' AND market=? ORDER BY seq")
          .all(market),
      );
    for (const row of delisted) release(books, ledger, row, 'cancelled');
    return expired.length + delisted.length;
  }

  /** Lets readers hide dead quotes without taking the writer lock on every request. */
  private expireOverdue() {
    const overdue = "SELECT 1 FROM exchange_orders WHERE status='open' AND expires_at <= ? LIMIT 1";
    if (this.db.query(overdue).get(Date.now())) this.sweep();
  }

  /** The server calls this every second, so reservations come back even when nobody trades. */
  sweep(now?: number): number {
    if (now !== undefined && !Number.isSafeInteger(now)) throw new Error('Invalid exchange clock');
    return this.tx.run((books, clock) => this.closeEnded(books, now ?? clock));
  }

  /** A new user order. A lost reply is replayed before this, so closing a market never breaks a retry. */
  private checkUserOrder(books: Books, owner: string, command: Prepared) {
    const { market, input } = command;
    const best = getBookSideLevels(books.read(market), input.side === 'buy' ? 1 : 0, 1)[0];
    this.listing.admit(command, best && best.priceTicks * market.tick);
    const open = this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM exchange_orders WHERE owner=? AND status='open'")
      .get(owner)!.n;
    if (open >= MAX_OPEN_ORDERS) throw new Error('TOO_MANY_OPEN_ORDERS');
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
      this.closeEnded(books, now);
      const prior = this.replay(userId, command);
      if (prior) return prior;
      this.checkUserOrder(books, userId, command);
      return admit(books, new Settlement(this.db, now), userId, command, now);
    });
  }

  cancel(userId: string, id: string): Order {
    requireTrader(userId);
    return this.tx.run((books, now) => {
      this.closeEnded(books, now);
      const row = this.db
        .query<OrderRow, [string, string]>('SELECT * FROM exchange_orders WHERE id=? AND owner=?')
        .get(id, userId);
      if (!row) throw new Error('Order not found');
      if (row.status === 'open') release(books, new Settlement(this.db, now), row, 'cancelled');
      return orderView(row);
    });
  }

  /** Replace all quotes of a dedicated maker atomically, except the orders named in `keep`: they hold their place
   * in the queue. A retry of an old batch never cancels its successor and never extends the original lease. */
  replaceQuotes(
    userId: string,
    quotes: readonly OrderInput[],
    expiresAt: number,
    scope?: ReadonlySet<string>,
    keep?: ReadonlySet<string>,
  ): Order[] {
    requireTrader(userId);
    if (!Number.isSafeInteger(expiresAt)) throw new Error('Quote lease required');
    const commands = quotes.map(quote => prepare(quote, expiresAt));
    if (scope && commands.some(c => !scope.has(c.market.id))) throw new Error('Quote outside replacement markets');
    if (new Set(commands.map(c => c.input.clientOrderId)).size !== quotes.length) {
      throw new Error('Duplicate clientOrderId in quote batch');
    }
    return this.tx.run((books, now) => {
      this.closeEnded(books, now);
      if (commands.some(c => !this.listing.quoting(c.market))) throw new QuoteRefused('MARKET_NOT_OPEN');
      const previous = commands.map(c => this.replay(userId, c)).filter((row): row is Order => row !== null);
      if (previous.length === commands.length && previous.length) return previous;
      if (previous.length) throw new Error('Quote batch mixes old and new clientOrderIds');
      const ledger = new Settlement(this.db, now);
      for (const row of this.open(userId)) {
        if (row.expires_at === null || (scope && !scope.has(row.market)) || keep?.has(row.id)) continue;
        if (quotes.length && row.expires_at > expiresAt) throw new Error('Stale quote lease');
        release(books, ledger, row, 'cancelled');
      }
      const placed = commands.map(c => admit(books, ledger, userId, c, now));
      forgetQuotes(this.db, userId, now);
      return placed;
    });
  }

  /** The lease belongs to the maker process, independently of the immutable
   * order parameters. Renewing unchanged quotes preserves price/time priority. */
  renewQuotes(userId: string, expiresAt: number): number {
    requireTrader(userId);
    return this.tx.run((books, now) => {
      if (!Number.isSafeInteger(expiresAt)) throw new Error('Quote lease required');
      if (expiresAt <= now) throw new QuoteRefused('Quote lease expired');
      this.closeEnded(books, now);
      return this.db
        .query("UPDATE exchange_orders SET expires_at=? WHERE owner=? AND status='open' AND expires_at IS NOT NULL")
        .run(expiresAt, userId).changes;
    });
  }

  book(marketId: string) {
    const market = getMarket(marketId);
    this.expireOverdue();
    return this.tx.read(books => {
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

  /** What an immediate order really traded. Balances also move for other reasons, such as an expiring quote. */
  taken(order: Order): { size: bigint; value: bigint; fee: bigint } {
    const market = getMarket(order.market);
    const total = { size: 0n, value: 0n, fee: 0n };
    const trades = this.db.query<TradeRow, [string]>('SELECT * FROM exchange_trades WHERE taker_id=?').all(order.id);
    for (const trade of trades) {
      total.size += BigInt(trade.amount);
      total.value += notional(market, BigInt(trade.amount), BigInt(trade.price));
      total.fee += BigInt(trade.fee);
    }
    return total;
  }

  /**
   * Everything that `read` returns belongs to one moment, and no writer waits for it. Such a read must not write: that
   * fails when another connection wrote first. So overdue orders are closed before it, and `account` leaves them alone.
   */
  snapshot<T>(read: () => T): T {
    this.expireOverdue();
    return this.db.transaction(read).deferred();
  }

  account(userId: string): { orders: Order[]; fills: Fill[]; held: Record<string, string> } {
    if (!this.db.inTransaction) this.expireOverdue();
    return this.tx.read(() => {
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
