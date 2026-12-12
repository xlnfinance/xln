import type { Database } from 'bun:sqlite';
import type { BookEvent } from '../../core/books/swap/core';
import { type Asset, type Market } from '../bridge/markets';
import { moveAvailable } from '../store';
import { FEE_ACCOUNT, notional, reservation, TAKER_BPS, type OrderRow } from './exchange-model';

type Match = Extract<BookEvent, { type: 'TRADE' }>;
type Reason = 'reserve' | 'cancelled' | 'expired' | 'settle' | 'fee';

/** All deltas are in asset atoms. A positive hold removes funds from the
 * existing spendable balance, so normal custody withdrawals respect it too. */
export class Settlement {
  constructor(
    private readonly db: Database,
    private readonly now: number,
  ) {}

  private post(
    order: OrderRow,
    asset: Asset,
    free: bigint,
    held: bigint,
    reason: Reason,
    tradeId: string | null = null,
  ) {
    const owner = reason === 'fee' ? FEE_ACCOUNT : order.owner;
    if (free !== 0n) moveAvailable(this.db, owner, asset.tokenId, free, this.now, asset.symbol);
    this.db
      .query(
        `
      INSERT INTO exchange_ledger(market, owner, token_id, order_id, trade_id, reason, created_at, available_delta, held_delta)
      VALUES(?,?,?,?,?,?,?,?,?)
    `,
      )
      .run(order.market, owner, asset.tokenId, order.id, tradeId, reason, this.now, free.toString(), held.toString());
  }

  reserve(order: OrderRow, market: Market) {
    const { asset, atoms } = reservation(market, order.side, BigInt(order.amount), BigInt(order.price));
    this.post(order, asset, -atoms, atoms, 'reserve');
    this.db
      .query(
        `
      INSERT INTO exchange_orders(id, owner, client_id, market, side, tif, post_only, amount, price,
        remaining, status, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    `,
      )
      .run(
        order.id,
        order.owner,
        order.client_id,
        order.market,
        order.side,
        order.tif,
        order.post_only,
        order.amount,
        order.price,
        order.remaining,
        order.status,
        order.created_at,
        order.expires_at,
      );
  }

  release(order: OrderRow, market: Market, status: 'expired' | 'cancelled') {
    const { asset, atoms } = reservation(market, order.side, BigInt(order.remaining), BigInt(order.price));
    this.update(order, status, BigInt(order.remaining));
    this.post(order, asset, atoms, -atoms, status);
  }

  private update(row: OrderRow, status: OrderRow['status'], remaining: bigint) {
    const result = this.db
      .query(
        `
      UPDATE exchange_orders SET remaining=?, status=? WHERE id=? AND status='open' AND remaining=?
    `,
      )
      .run(remaining.toString(), status, row.id, row.remaining);
    if (result.changes !== 1) throw new Error('Exchange order changed during settlement');
    row.status = status;
    row.remaining = remaining.toString();
  }

  private consume(row: OrderRow, amount: bigint) {
    const next = BigInt(row.remaining) - amount;
    if (amount <= 0n || next < 0n) throw new Error('Invalid execution quantity');
    this.update(row, next === 0n ? 'filled' : 'open', next);
  }

  private maker(market: Market, taker: OrderRow, match: Match): OrderRow {
    const row = this.db.query<OrderRow, [string]>('SELECT * FROM exchange_orders WHERE id=?').get(match.makerOrderId);
    if (
      !row ||
      row.market !== market.id ||
      row.status !== 'open' ||
      row.side === taker.side ||
      row.owner !== match.makerOwnerId ||
      row.owner === taker.owner ||
      BigInt(row.remaining) !== market.lot * match.makerQtyBefore ||
      BigInt(row.price) !== market.tick * match.price ||
      (row.expires_at !== null && row.expires_at <= this.now)
    ) {
      throw new Error('Exchange maker state mismatch');
    }
    return row;
  }

  settle(market: Market, taker: OrderRow, events: readonly BookEvent[]) {
    // Carry fractional atoms across fills of a single incoming order.
    let residue = 0n;
    for (const event of events) {
      // The preceding TRADE already applied the maker's partial reduction.
      if (event.type === 'ACK' || event.type === 'REDUCED') continue;
      if (event.type !== 'TRADE' || event.takerOrderId !== taker.id || event.takerOwnerId !== taker.owner) {
        throw new Error('Unexpected order book event');
      }
      const maker = this.maker(market, taker, event);
      const amount = market.lot * event.qty;
      const price = market.tick * event.price;
      const quote = notional(market, amount, price);
      const buying = taker.side === 'buy';
      if (buying ? price > BigInt(taker.price) : price < BigInt(taker.price))
        throw new Error('Execution outside limit');
      const gross = buying ? amount : quote;
      const numerator = residue + gross * BigInt(TAKER_BPS);
      const fee = numerator / 10_000n;
      residue = numerator % 10_000n;
      const id = crypto.randomUUID();
      this.consume(maker, amount);
      this.consume(taker, amount);
      const buyer = buying ? taker : maker;
      const seller = buying ? maker : taker;
      const locked = notional(market, amount, BigInt(buyer.price));
      // Debit both reservations at their original limits and return the spread.
      this.post(buyer, market.quote, locked - quote, -locked, 'settle', id);
      this.post(buyer, market.base, amount - (buying ? fee : 0n), 0n, 'settle', id);
      this.post(seller, market.base, 0n, -amount, 'settle', id);
      this.post(seller, market.quote, quote - (buying ? 0n : fee), 0n, 'settle', id);
      if (fee > 0n) this.post(taker, buying ? market.base : market.quote, fee, 0n, 'fee', id);
      this.db
        .query(
          `
        INSERT INTO exchange_trades(id,market,maker,maker_id,taker,taker_id,side,price,amount,fee,fee_bps,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      `,
        )
        .run(
          id,
          market.id,
          maker.owner,
          maker.id,
          taker.owner,
          taker.id,
          taker.side,
          price.toString(),
          amount.toString(),
          fee.toString(),
          TAKER_BPS,
          this.now,
        );
    }
    if (taker.tif === 'FOK' && taker.remaining !== '0') throw new Error('FOK remainder');
  }
}
