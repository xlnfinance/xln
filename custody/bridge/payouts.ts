import type { CustodyStore } from '../store';
import { TAKER_BPS, notional } from '../exchange/exchange-model';
import type { Bridge } from './bridge-api';
import { atoms, atomsOrZero, getMarket, units } from './markets';
import { decodePayoutQuote } from './quote-codec';

export type PayoutQuote = {
  id: string;
  symbol: 'BTC' | 'SOL';
  network: string;
  amount: string;
  address: string;
  price: string;
  cost: string;
  maxCost: string;
  fee: string;
  networkFee: string;
  net: string;
  expiresAt: number;
};
type Row = {
  quote: string;
  spent: string | null;
  orderId: string | null;
  transferId: string | null;
  status: string | null;
  txId: string | null;
};

// Preflight uses the same gateway and network that will submit the payment.
// The signer pays the miner/validator fee out of the listed network fee. Net is exactly what it must send.
export class Payouts {
  constructor(
    private readonly store: CustodyStore,
    private readonly bridge: Bridge,
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS payouts(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, quote TEXT NOT NULL, expires INTEGER NOT NULL,
      order_id TEXT UNIQUE, transfer_id TEXT UNIQUE, spent TEXT,
      CHECK ((order_id IS NULL) = (transfer_id IS NULL) AND (spent IS NULL) = (transfer_id IS NULL))
    );
    CREATE INDEX IF NOT EXISTS payout_expiry ON payouts(expires) WHERE transfer_id IS NULL`);
  }

  async quote(owner: string, input: Record<string, unknown>) {
    const symbol = input?.['symbol'],
      address = input?.['address'];
    if ((symbol !== 'BTC' && symbol !== 'SOL') || typeof address !== 'string') throw Error('INVALID_PAYOUT');
    const market = getMarket(symbol + '-USDC');
    const { base, quote } = market;
    const size = atoms(input['amount'], base);
    if (size % market.lot !== 0n) throw Error('Invalid amount step: ' + units(market.lot, base));
    const network = await this.bridge.rails.checkDestination(symbol, address);
    let remaining = size,
      cost = 0n,
      limit = 0n;
    for (const ask of this.bridge.exchange.book(market.id).asks) {
      const level = atoms(ask.amount, base);
      const fill = level < remaining ? level : remaining;
      limit = atoms(ask.price, quote);
      cost += notional(market, fill, limit);
      remaining -= fill;
      if (!remaining) break;
    }
    if (remaining) throw Error('INSUFFICIENT_BOOK_DEPTH');
    const maxCost = notional(market, size, limit);
    if (this.store.getBalanceAmount(owner, quote.tokenId) < maxCost) throw Error('Insufficient custody balance');
    const fee = (size * BigInt(TAKER_BPS)) / 10000n;
    const payout = this.bridge.rails.quote(owner, base, size - fee);
    const now = Date.now();
    const q: PayoutQuote = {
      id: 'po_' + crypto.randomUUID().replaceAll('-', ''),
      symbol,
      address,
      network,
      price: units(limit, quote),
      amount: units(size, base),
      net: units(payout.net, base),
      networkFee: units(payout.fee, base),
      fee: units(fee, base),
      cost: units(cost, quote),
      maxCost: units(maxCost, quote),
      expiresAt: now + 30_000,
    };
    this.store.db.run('DELETE FROM payouts WHERE transfer_id IS NULL AND expires<?', [now - 60_000]);
    this.store.db.run('INSERT INTO payouts(id,owner,quote,expires) VALUES(?,?,?,?)', [
      q.id,
      owner,
      JSON.stringify(q),
      q.expiresAt,
    ]);
    return this.status(owner, q.id);
  }

  status(owner: string, id: unknown) {
    if (typeof id !== 'string') throw Error('INVALID_PAYOUT');
    const row = this.store.db
      .query<Row, [string, string]>(
        `
      SELECT p.quote,p.order_id AS orderId,p.transfer_id AS transferId,p.spent,t.status,t.txId
      FROM payouts p LEFT JOIN bridge_transfers t ON t.id=p.transfer_id AND t.owner=p.owner
      WHERE p.owner=? AND p.id=?`,
      )
      .get(owner, id);
    // Only a quote that bought nothing is ever deleted, a minute after its end.
    if (!row) throw Error(/^po_[0-9a-f]{32}$/.test(id) ? 'QUOTE_EXPIRED' : 'INVALID_PAYOUT');
    const { quote, ...view } = row;
    const q = decodePayoutQuote(quote);
    if (row.transferId && !row.status) throw Error('PAYOUT_TRANSFER_MISSING');
    return { ...q, ...view, status: row.status ?? (Date.now() >= q.expiresAt ? 'expired' : 'quoted') };
  }

  confirm(owner: string, id: unknown) {
    const db = this.store.db;
    return db
      .transaction(() => {
        const q = this.status(owner, id);
        if (q.transferId) return q;
        if (q.status !== 'quoted') throw Error('QUOTE_EXPIRED');
        const { base, quote, id: market } = getMarket(q.symbol + '-USDC');
        const { rails, exchange } = this.bridge;
        if (!rails.available(base) || rails.networkName(base) !== q.network) throw Error('MARKET_OFFLINE');
        const order = exchange.place(owner, {
          side: 'buy',
          market,
          clientOrderId: q.id,
          amount: q.amount,
          price: q.price,
          timeInForce: 'FOK',
          postOnly: false,
        });
        const { size, value: spent, fee } = exchange.taken(order);
        const received = size - fee;
        const expected = atoms(q.net, base) + atomsOrZero(q.networkFee, base);
        if (order.status !== 'filled' || spent <= 0n || spent > atoms(q.cost, quote) || received !== expected)
          throw Error('PRICE_CHANGED_REVIEW_AGAIN');
        // Commit the buy, native reserve and durable outbox reference together.
        // The existing rails worker handles broadcast and polling after commit.
        const transfer = rails.request(owner, 'withdrawal', {
          clientId: q.id,
          symbol: q.symbol,
          amount: units(received, base),
          fee: q.networkFee,
          address: q.address,
        });
        if (transfer.status !== 'reserved') throw Error('PAYOUT_RESERVE_FAILED');
        db.run('UPDATE payouts SET order_id=?,transfer_id=?,spent=? WHERE id=?', [
          order.id,
          transfer.id,
          units(spent, quote),
          q.id,
        ]);
        return this.status(owner, q.id);
      })
      .immediate();
  }
}
