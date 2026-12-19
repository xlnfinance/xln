import type { BridgeConfig } from './bridge-config';
import { Exchange, TAKER_BPS, type OrderInput } from '../exchange/exchange';
import { Listing } from './listing';
import { ASSETS, MARKETS, getMarket, units } from './markets';
import { Rails, SocketNetwork } from './rails';
import type { CustodyStore } from '../store';

export class Bridge {
  readonly rails: Rails;
  readonly exchange: Exchange;
  readonly listing: Listing;

  constructor(
    private readonly store: CustodyStore,
    private readonly config: BridgeConfig,
    private readonly walletUrl: string,
  ) {
    this.listing = new Listing(store.db, config.mode === 'simulation');
    const network = config.socket ? new SocketNetwork(config.socket) : undefined;
    this.rails = new Rails(store, config, network, this.listing);
    this.exchange = new Exchange(store.db, this.listing);
  }

  catalog() {
    return {
      mode: this.config.mode,
      walletUrl: this.walletUrl,
      swapUrl: new URL('/ui/swap?mode=same', this.walletUrl).href,
      feeBps: TAKER_BPS,
      markets: MARKETS.map(market => ({
        id: market.id,
        base: market.base.symbol,
        quote: market.quote.symbol,
        lot: units(market.lot, market.base),
        tick: units(market.tick, market.quote),
        enabled: this.rails.enabled(market.base),
        ...this.listing.market(market),
        upcoming: this.listing.upcoming(market.id),
      })),
      assets: ASSETS.map(asset => ({
        ...asset,
        ...this.listing.asset(asset),
        network: this.rails.networkName(asset),
        testNetwork: this.rails.testNetwork(asset),
        rail: asset.network === 'XLN' ? 'xln' : 'native',
        enabled: this.rails.available(asset),
      })),
    };
  }

  dashboard(user: string) {
    const { orders, fills, held } = this.exchange.account(user);
    const balances = new Map(this.store.getBalances(user).map(row => [row.tokenId, row.amountMinor]));
    return {
      runtimeId: this.store.runtimeId(user),
      orders,
      fills,
      portfolio: ASSETS.map(asset => ({
        symbol: asset.symbol,
        available: units(balances.get(asset.tokenId) ?? 0n, asset),
        held: held[asset.symbol] ?? '0',
      })),
      transfers: this.rails.list(user),
    };
  }

  async post(path: string, user: string, req: Request) {
    const body: unknown = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('INVALID_REQUEST');
    const input = body as Record<string, unknown>;
    switch (path) {
      case '/api/orders': {
        const order = body as OrderInput;
        // Trading needs no live node: both sides are already inside the ledger.
        if (!this.rails.enabled(getMarket(order.market).base)) throw new Error('MARKET_OFFLINE');
        return { order: this.exchange.place(user, order) };
      }
      case '/api/cancel': {
        if (typeof input['id'] !== 'string') throw new Error('INVALID_ORDER_ID');
        return { order: this.exchange.cancel(user, input['id']) };
      }
      case '/api/simulate-deposit':
        return { transfer: this.rails.request(user, 'deposit', input) };
      case '/api/native-withdraw':
        return { transfer: await this.rails.withdraw(user, input) };
      case '/api/address':
        return await this.rails.address(user, String(input['symbol']));
      default:
        throw new Error('UNKNOWN_OPERATION');
    }
  }
}

export function publicMessage(error: unknown) {
  if (error instanceof Error) {
    switch (error.message) {
      case 'FOK cannot fill entirely':
        return 'The book changed. Review a fresh price or reduce the amount.';
      case 'STP cancel taker':
        return 'This order would trade against your own order.';
      case 'postOnly would cross':
        return 'The price moved. Post only would trade immediately.';
    }
  }
  if (error instanceof Error && error.message.startsWith('CUSTODY_RESERVE_BEFORE_CUTOVER:')) {
    return 'CUSTODY_RESERVE_BEFORE_CUTOVER';
  }
  if (error instanceof Error && error.message.startsWith('CUSTODY_RESERVE_ANCHOR_NOT_READY')) {
    return 'CUSTODY_RESERVE_ANCHOR_NOT_READY';
  }
  if (
    error instanceof Error &&
    (/^[A-Z_0-9]{3,80}$/.test(error.message) ||
      /^(?:Invalid (?:price step|amount step|order side|time in force|clientOrderId)|Post-only requires GTC|Insufficient custody balance|Order not found|clientOrderId already used)/.test(
        error.message,
      ))
  )
    return error.message;
  return 'REQUEST_FAILED';
}
