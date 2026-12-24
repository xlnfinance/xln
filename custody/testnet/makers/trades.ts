import type { Exchange } from '../../exchange/exchange';
import type { Listing } from '../../bridge/listing';
import { atoms, atomsOrZero, getMarket, MARKETS, units } from '../../bridge/markets';
import { notional } from '../../exchange/exchange-model';
import type { CustodyStore } from '../../store';

/** One trade every 15 seconds over all markets, about 10 MB of ledger a day. */
const TRADE_EVERY = 15_000;
/** No more than this for ever: trades cannot be pruned, because balances are proven from them. */
const MAX_TRADES = 150_000;
/** Our second account never pays more than this over the reference price, whoever placed the best order. */
const MAX_DISTANCE_BPS = 50n;
const POPULAR: Record<string, number> = { BTC: 8, SOL: 5, XRP: 3, DOGE: 2 };
const weight = (id: string) => {
  const { base, quote } = getMarket(id);
  return (POPULAR[base.symbol] ?? 1) * (quote.symbol === 'WETH' ? 1 : 3);
};

/**
 * The second test account. It buys and sells at the best price that stands in the book, so the last price, the list
 * of trades and the depth of a market without visitors stay alive. It pays the fee and moves balances as any other
 * account does. It takes a visitor's order too, if that is the best one.
 */
export class TestTrades {
  private next = 0;

  constructor(
    private readonly store: CustodyStore,
    private readonly exchange: Exchange,
    private readonly listing: Listing,
    private readonly owner: string,
    private readonly random: () => number = Math.random,
  ) {}

  /** A market that never traded has no last price at all, so it comes before the others. */
  private pick(now: number) {
    const open = MARKETS.filter(market => this.listing.market(market).phase === 'full');
    const traded = this.store.db.query('SELECT 1 FROM exchange_trades WHERE market=? LIMIT 1');
    const silent = open.filter(market => !traded.get(market.id));
    if (now < this.next) return undefined;
    // Silent markets are served faster, but only every second time: one that has no orders must not stop the others.
    if (silent.length && this.random() < 0.5) return silent[Math.floor(this.random() * silent.length)];
    this.next = now + TRADE_EVERY * (0.3 + 1.4 * this.random());
    let ticket = this.random() * open.reduce((sum, market) => sum + weight(market.id), 0);
    return open.find(market => (ticket -= weight(market.id)) < 0);
  }

  /** At most one trade. Returns the market that it took place in. */
  tick(prices: Record<string, string>, now = Date.now()): string | null {
    const market = this.pick(now);
    if (!market) return null;
    const { base, quote, lot } = market;
    const { minNotional } = this.listing.market(market);
    const mark = atoms(prices[market.id], quote);
    return this.store.db
      .transaction(() => {
        const { last } = this.store.db
          .query<{ last: number }, []>('SELECT MAX(seq) AS last FROM exchange_trades')
          .get()!;
        if (last >= MAX_TRADES) return null;
        const buying = this.random() < 0.5;
        const book = this.exchange.book(market.id);
        const best = (buying ? book.asks : book.bids)[0];
        if (!best) return null;
        const price = atoms(best.price, quote);
        const worse = buying ? price - mark : mark - price;
        if (worse * 10_000n > mark * MAX_DISTANCE_BPS) return null;
        const free = this.store.getBalanceAmount(this.owner, (buying ? quote : base).tokenId);
        const affordable = buying ? free / notional(market, lot, price) : free / lot;
        const wanted = (atoms(best.amount, base) / lot) * BigInt(20 + Math.floor(this.random() * 81));
        let lots = wanted / 100n || 1n;
        if (lots > affordable) lots = affordable;
        if (!lots || notional(market, lots * lot, price) < atomsOrZero(minNotional, quote)) return null;
        this.exchange.place(this.owner, {
          market: market.id,
          side: buying ? 'buy' : 'sell',
          amount: units(lots * lot, base),
          price: best.price,
          timeInForce: 'FOK',
          postOnly: false,
          clientOrderId: crypto.randomUUID(),
        });
        return market.id;
      })
      .immediate();
  }
}
