import { atoms, getMarket, units, type Market } from '../bridge/markets';

export const TAKER_BPS = 10;
export const FEE_ACCOUNT = '@exchange-fees';
/** The lease or the market phase ended while the maker was quoting. Nothing is wrong: the next tick decides anew. */
export class QuoteRefused extends Error {}

export type OrderInput = {
  market: string;
  side: 'buy' | 'sell';
  amount: string;
  price: string;
  timeInForce: 'GTC' | 'FOK';
  postOnly: boolean;
  clientOrderId: string;
};

export type Order = OrderInput & {
  id: string;
  status: 'open' | 'filled' | 'cancelled' | 'expired';
  remaining: string;
  filled: string;
  createdAt: number;
  expiresAt: number | null;
};

export type OrderRow = {
  id: string;
  market: string;
  owner: string;
  client_id: string;
  side: Order['side'];
  tif: Order['timeInForce'];
  post_only: number;
  price: string;
  amount: string;
  remaining: string;
  status: Order['status'];
  created_at: number;
  expires_at: number | null;
};

export type TradeRow = {
  id: string;
  market: string;
  maker: string;
  taker: string;
  maker_id: string;
  taker_id: string;
  side: Order['side'];
  price: string;
  amount: string;
  fee: string;
  fee_bps: number;
  created_at: number;
};

export function prepare(input: OrderInput, expiresAt?: number) {
  if (!input || typeof input.market !== 'string') throw new Error('Market required');
  const market = getMarket(input.market);
  if (input.side !== 'buy' && input.side !== 'sell') throw new Error('Invalid order side');
  if (input.timeInForce !== 'GTC' && input.timeInForce !== 'FOK') throw new Error('Invalid time in force');
  if (typeof input.postOnly !== 'boolean' || (input.postOnly && input.timeInForce !== 'GTC')) {
    throw new Error('Post-only requires GTC');
  }
  if (expiresAt !== undefined && (!input.postOnly || !Number.isSafeInteger(expiresAt))) {
    throw new Error('A leased quote must be post-only and have an expiry time');
  }
  if (typeof input.clientOrderId !== 'string' || !/^[A-Za-z0-9_.:-]{1,96}$/.test(input.clientOrderId)) {
    throw new Error('Invalid clientOrderId');
  }
  const price = atoms(input.price, market.quote);
  const amount = atoms(input.amount, market.base);
  if (price % market.tick) throw new Error('Invalid price step: ' + units(market.tick, market.quote));
  if (amount % market.lot) throw new Error('Invalid amount step: ' + units(market.lot, market.base));
  return { market, price, amount, input, expiry: expiresAt ?? null };
}
export type Prepared = ReturnType<typeof prepare>;

// The market grid guarantees that *every* partial execution settles in whole atoms.
export function notional(market: Market, amount: bigint, price: bigint): bigint {
  const scale = 10n ** BigInt(market.base.decimals);
  const product = amount * price;
  if (product % scale !== 0n) throw new Error('Inexact exchange notional');
  return product / scale;
}

export function reservation(market: Market, side: Order['side'], amount: bigint, price: bigint) {
  return side === 'buy'
    ? { asset: market.quote, atoms: notional(market, amount, price) }
    : { asset: market.base, atoms: amount };
}

export function orderView(row: OrderRow): Order {
  const { base, quote } = getMarket(row.market);
  return {
    id: row.id,
    market: row.market,
    side: row.side,
    price: units(BigInt(row.price), quote),
    amount: units(BigInt(row.amount), base),
    remaining: units(BigInt(row.remaining), base),
    filled: units(BigInt(row.amount) - BigInt(row.remaining), base),
    timeInForce: row.tif,
    postOnly: Boolean(row.post_only),
    clientOrderId: row.client_id,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function tradeView(row: TradeRow) {
  const { base, quote } = getMarket(row.market);
  return {
    id: row.id,
    side: row.side,
    amount: units(BigInt(row.amount), base),
    price: units(BigInt(row.price), quote),
    createdAt: row.created_at,
  };
}

export function fillView(row: TradeRow, userId: string) {
  const market = getMarket(row.market);
  const taker = row.taker === userId;
  const opposite = row.side === 'buy' ? 'sell' : 'buy';
  const side: Order['side'] = taker ? row.side : opposite;
  const receive = side === 'buy' ? market.base : market.quote;
  return {
    ...tradeView(row),
    market: row.market,
    side,
    orderId: taker ? row.taker_id : row.maker_id,
    liquidity: taker ? ('taker' as const) : ('maker' as const),
    quoteAmount: units(notional(market, BigInt(row.amount), BigInt(row.price)), market.quote),
    feeBps: taker ? row.fee_bps : 0,
    fee: taker ? units(BigInt(row.fee), receive) : '0',
    feeAsset: receive.symbol,
  };
}
export type Fill = ReturnType<typeof fillView>;
