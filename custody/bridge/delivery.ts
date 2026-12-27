import { publicWithdrawalStatus, type CustodyStore, type SessionRecord } from '../store';
import type { DaemonRpcClient, DaemonRoute } from '../daemon-client';
import { serializeTaggedJson } from '../../core/protocol/serialization';
import { TAKER_BPS, notional } from '../exchange/exchange-model';
import { atoms, units, getAsset, getMarket, XLN_ASSETS } from './markets';
import { decodeDeliveryQuote } from './quote-codec';
import type { Bridge } from './bridge-api';

export type DeliveryQuote = {
  id: string;
  source: string;
  asset: string;
  amount: string;
  entityId: string;
  net: string;
  routeFee: string;
  tradeFee: string;
  gross: string;
  price: string;
  expiresAt: number;
};
type Row = {
  id: string;
  owner: string;
  quote: string;
  path: string;
  bank_pending: number;
  reference: string | null;
  provider: string | null;
  order_id: string | null;
};
function read(store: CustodyStore, id: unknown) {
  if (typeof id !== 'string') throw new Error('INVALID_DELIVERY');
  const row = store.db.query<Row, [string]>('SELECT * FROM deliveries WHERE id=?').get(id);
  if (!row) throw new Error('INVALID_DELIVERY');
  return { row, quote: decodeDeliveryQuote(row.quote) };
}
function reserve(store: CustodyStore, row: Row, q: DeliveryQuote) {
  const token = getAsset(q.asset);
  const net = atoms(q.net, token);
  const fee = q.routeFee === '0' ? 0n : atoms(q.routeFee, token);
  const id = 'wd_' + q.id;
  const now = Date.now();
  store.reserveWithdrawal({
    id,
    userId: row.owner,
    targetEntityId: q.entityId,
    tokenId: token.tokenId,
    amountMinor: net + fee,
    requestedAmountMinor: net,
    feeMinor: fee,
    description: 'custody-withdrawal:' + id + ' requested:' + net + ' fee:' + fee,
    routeJson: row.path,
    commandId: 'custody:' + id,
    createdAt: now,
    startedAtMs: now,
  });
}

// Operator-only local settlement. The reference identifies one completed test
// payment. Funds come from an existing provider balance on the same ledger.
export function settleDemo(store: CustodyStore, id: string, provider: string, reference: string, usd: string) {
  return store.db
    .transaction(() => {
      const { row, quote: q } = read(store, id);
      if (
        !row.bank_pending ||
        q.source !== 'USD' ||
        q.asset !== 'USDC' ||
        q.amount !== usd ||
        !store.runtimeId(provider) ||
        provider === row.owner ||
        !/^test_[a-zA-Z0-9_-]{8,80}$/.test(reference)
      )
        throw new Error('INVALID_SETTLEMENT');
      if (row.reference) {
        if (row.provider !== provider || row.reference !== reference) throw new Error('SETTLEMENT_CONFLICT');
        return id;
      }
      if (q.expiresAt <= Date.now()) throw new Error('QUOTE_EXPIRED');
      const token = getAsset(q.asset);
      const total = atoms(q.gross, token);
      store.db.run('UPDATE deliveries SET provider=?,reference=? WHERE id=?', [provider, reference, id]);
      store.moveAvailable(provider, token.tokenId, -total);
      store.moveAvailable(row.owner, token.tokenId, total);
      reserve(store, row, q);
      return id;
    })
    .immediate();
}

export class Delivery {
  constructor(
    private store: CustodyStore,
    private bridge: Bridge,
    private daemon: Pick<DaemonRpcClient, 'findRoutes'>,
    private entity: string,
    private bankDemo: boolean,
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
   id TEXT PRIMARY KEY,owner TEXT NOT NULL,quote TEXT NOT NULL,path TEXT NOT NULL,expires INTEGER NOT NULL,
   bank_pending INTEGER NOT NULL DEFAULT 0,reference TEXT UNIQUE,provider TEXT,order_id TEXT UNIQUE
  ); CREATE INDEX IF NOT EXISTS delivery_expiry ON deliveries(expires) WHERE order_id IS NULL AND reference IS NULL`);
  }

  private sell(user: string, source: string, asset: string, amount: string) {
    if (source === 'USD') {
      if (!this.bankDemo || asset !== 'USDC' || !/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(amount))
        throw new Error('BANK_DEMO_UNAVAILABLE');
      return { gross: atoms(amount, getAsset(asset)), trade: 0n, price: '1' };
    }
    if (source === asset) {
      const token = getAsset(asset);
      const gross = atoms(amount, token);
      if (this.store.getBalanceAmount(user, token.tokenId) < gross) throw new Error('Insufficient custody balance');
      return { gross, trade: 0n, price: '1' };
    }
    const market = getMarket(source + '-' + asset);
    if (!this.bridge.rails.available(market.base)) throw new Error('MARKET_OFFLINE');
    const size = atoms(amount, market.base);
    if (size % market.lot) throw new Error('Invalid amount step: ' + units(market.lot, market.base));
    if (this.store.getBalanceAmount(user, market.base.tokenId) < size) throw new Error('Insufficient custody balance');
    let left = size,
      gross = 0n,
      price = '';
    for (const bid of this.bridge.exchange.book(market.id).bids) {
      const level = atoms(bid.amount, market.base);
      const fill = level < left ? level : left;
      price = bid.price;
      gross += notional(market, fill, atoms(price, market.quote));
      left -= fill;
      if (!left) break;
    }
    if (left > 0n) throw new Error('INSUFFICIENT_BOOK_DEPTH');
    return { price, gross, trade: (gross * BigInt(TAKER_BPS)) / 10000n };
  }

  private async route(entityId: string, tokenId: number, budget: bigint) {
    let net = budget;
    let best: { net: bigint; fee: bigint; path: string[] } | undefined;
    for (let i = 0; i < 5 && net > 0n; i++) {
      const { routes } = await this.daemon.findRoutes({
        sourceEntityId: this.entity,
        targetEntityId: entityId,
        tokenId,
        amount: String(net),
      });
      const usable = routes.filter(
        (r: DaemonRoute) =>
          r.path[0] === this.entity &&
          r.path.at(-1) === entityId &&
          BigInt(r.recipientAmount) === net &&
          BigInt(r.totalFee) >= 0n &&
          BigInt(r.senderAmount) === net + BigInt(r.totalFee),
      );
      usable.sort((a, b) => {
        const lenDiff = a.path.length - b.path.length;
        if (lenDiff !== 0) return lenDiff;
        const feeDiff = BigInt(a.totalFee) - BigInt(b.totalFee);
        return feeDiff < 0n ? -1 : feeDiff > 0n ? 1 : 0;
      });
      const route = usable[0];
      if (!route) break;
      const fee = BigInt(route.totalFee);
      if (net + fee <= budget && (!best || net > best.net)) best = { net, fee, path: route.path };
      if (net + fee === budget) break;
      net = budget - fee;
    }
    if (!best) throw new Error('NO_FUNDED_ROUTE');
    return best;
  }

  async quote(session: SessionRecord, input: Record<string, unknown>) {
    const { entityId, userId } = session;
    if (!entityId || entityId === this.entity) throw new Error('LOGIN_WITH_RECEIVING_WALLET');
    const { source, asset, amount } = input;
    const token = XLN_ASSETS.find(a => a.symbol === asset);
    if (!token || typeof source !== 'string' || typeof asset !== 'string' || typeof amount !== 'string')
      throw new Error('INVALID_DELIVERY');
    const { gross, trade, price } = this.sell(userId, source, asset, amount);
    const { net, fee, path } = await this.route(entityId, token.tokenId, gross - trade);
    if (this.store.getSessionByToken(session.token)?.entityId !== entityId) throw new Error('LOGIN_REQUIRED');
    const now = Date.now();
    const q: DeliveryQuote = {
      id: 'dv_' + crypto.randomUUID().replaceAll('-', ''),
      entityId,
      source,
      asset,
      amount,
      price,
      gross: units(gross, token),
      net: units(net, token),
      routeFee: units(fee, token),
      tradeFee: units(trade, token),
      expiresAt: now + (source === 'USD' ? 300000 : 30000),
    };
    this.store.db.run(
      "DELETE FROM deliveries WHERE expires<? AND order_id IS NULL AND reference IS NULL AND bank_pending=0 AND NOT EXISTS (SELECT 1 FROM withdrawals WHERE withdrawals.id='wd_'||deliveries.id)",
      [now - 60000],
    );
    this.store.db.run('INSERT INTO deliveries(id,owner,quote,path,expires) VALUES (?,?,?,?,?)', [
      q.id,
      userId,
      JSON.stringify(q),
      serializeTaggedJson(path),
      q.expiresAt,
    ]);
    return { ...q, status: 'quoted' };
  }

  status(session: SessionRecord, id: unknown) {
    const { row, quote } = read(this.store, id);
    if (row.owner !== session.userId) throw new Error('INVALID_DELIVERY');
    const withdrawal = this.store.getWithdrawalById('wd_' + quote.id);
    const status = withdrawal
      ? publicWithdrawalStatus(withdrawal)
      : quote.expiresAt <= Date.now()
        ? 'expired'
        : row.bank_pending
          ? 'bank_pending'
          : 'quoted';
    return { ...quote, status, withdrawalId: withdrawal?.id, orderId: row.order_id };
  }

  confirm(session: SessionRecord, id: unknown) {
    return this.store.db
      .transaction(() => {
        const current = this.status(session, id);
        if (current.status === 'expired') throw new Error('QUOTE_EXPIRED');
        if (current.status !== 'quoted') return current;
        const { row, quote: q } = read(this.store, id);
        if (q.entityId !== session.entityId || this.store.getSessionByToken(session.token)?.entityId !== q.entityId)
          throw new Error('LOGIN_WITH_RECEIVING_WALLET');
        if (q.source === 'USD') {
          if (!this.bankDemo) throw new Error('BANK_DEMO_UNAVAILABLE');
          this.store.db.run('UPDATE deliveries SET bank_pending=1 WHERE id=?', [q.id]);
        } else {
          if (q.source === q.asset) {
            reserve(this.store, row, q);
            return this.status(session, id);
          }
          const m = getMarket(q.source + '-' + q.asset);
          if (!this.bridge.rails.available(m.base)) throw new Error('MARKET_OFFLINE');
          const order = this.bridge.exchange.place(row.owner, {
            market: m.id,
            side: 'sell',
            timeInForce: 'FOK',
            postOnly: false,
            clientOrderId: q.id,
            price: q.price,
            amount: q.amount,
          });
          const { value, fee } = this.bridge.exchange.taken(order);
          const gained = value - fee;
          const expected = atoms(q.gross, m.quote) - (q.tradeFee === '0' ? 0n : atoms(q.tradeFee, m.quote));
          if (order.status !== 'filled' || gained < expected) throw new Error('PRICE_CHANGED_REVIEW_AGAIN');
          this.store.db.run('UPDATE deliveries SET order_id=? WHERE id=?', [order.id, q.id]);
          reserve(this.store, row, q);
        }
        return this.status(session, id);
      })
      .immediate();
  }
}
