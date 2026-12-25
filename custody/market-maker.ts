import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { type BridgeConfig, bridgeConfig } from './bridge/bridge-config';
import { Exchange, type OrderInput } from './exchange/exchange';
import {
  type Feed,
  type Ladder,
  ladder,
  makerFeed,
  seedSimulation,
  SIMULATION_ACCOUNT,
  validPlan,
} from './exchange/exchange-maker-plan';
import { type OrderRow, QuoteRefused, reservation } from './exchange/exchange-model';
import { Listing } from './bridge/listing';
import { ASSETS, atoms, getMarket, units } from './bridge/markets';
import { assertPinnedCustodyLedger } from './identity/claim';
import { CUSTODY_ENTITY_PIN_KEY } from './identity/pin';
import { CustodyStore } from './store';

const LOCK_TTL = 15_000;
const INTERVAL = 3_000;

type Session = { token: string; owner: string; deadline: number };
type Cycle = { markets: Map<string, { mid: bigint; count: number }>; expiresAt: number };
type Plan = NonNullable<ReturnType<typeof validPlan>>;

function lookup(store: CustodyStore, runtime: string | undefined) {
  const wallet = runtime?.toLowerCase();
  if (!wallet || !/^0x[0-9a-f]{40}$/.test(wallet)) throw new Error('Invalid BRIDGE_MM_RUNTIME');
  const account = store.db
    .query<{ user_id: string }, [string]>('SELECT user_id FROM wallet_owners WHERE runtime_id=?')
    .get(wallet);
  if (!account) throw new Error('BRIDGE_MM_RUNTIME must already own a funded account');
  return account.user_id;
}

export class MarketMaker {
  private readonly token = crypto.randomUUID();
  private readonly exchange: Exchange;
  private readonly listing: Listing;
  private readonly feed: Feed;
  private readonly owner: string;
  private cycle: Cycle | null = null;

  constructor(
    private readonly store: CustodyStore,
    config: BridgeConfig,
    env: Record<string, string | undefined> = process.env,
    private readonly shape: Ladder = ladder,
  ) {
    this.feed = makerFeed(config, env);
    store.bindMode(config.mode);
    this.owner = config.mode === 'simulation' ? SIMULATION_ACCOUNT : lookup(store, env['BRIDGE_MM_RUNTIME']);
    this.listing = new Listing(store.db, config.mode === 'simulation');
    this.exchange = new Exchange(store.db, this.listing);
    store.db.exec(`CREATE TABLE IF NOT EXISTS exchange_maker_lock (
      id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, owner TEXT NOT NULL, deadline INTEGER NOT NULL
    )`);
    store.db
      .transaction(() => {
        const previous = store.db.query<Session, []>('SELECT * FROM exchange_maker_lock WHERE id=1').get();
        const now = Date.now();
        if (previous && previous.deadline > now) throw new Error('Another market maker is active');
        if (previous) this.exchange.replaceQuotes(previous.owner, [], 0);
        store.db
          .query('INSERT OR REPLACE INTO exchange_maker_lock VALUES(1,?,?,?)')
          .run(this.token, this.owner, now + LOCK_TTL);
        if (config.mode === 'simulation') seedSimulation(store);
      })
      .immediate();
  }

  private quote(plan: Plan, scope: ReadonlySet<string> | undefined) {
    // Preview releasing all scoped holds together. Markets share funds, and a
    // maker must not see its own old ladder as a crossing price.
    if (!scope) this.exchange.replaceQuotes(this.owner, [], 0);
    else this.exchange.sweep();
    const funds = new Map(ASSETS.map(asset => [asset.symbol, this.store.getBalanceAmount(this.owner, asset.tokenId)]));
    const open = scope ? this.store.db.query<OrderRow, [string]>(
      "SELECT * FROM exchange_orders WHERE owner=? AND status='open' AND expires_at IS NOT NULL ORDER BY seq",
    ).all(this.owner).filter(row => scope.has(row.market)) : [];
    const openByMarket = Map.groupBy(open, row => row.market);
    for (const row of open) {
      const held = reservation(getMarket(row.market), row.side, BigInt(row.remaining), BigInt(row.price));
      funds.set(held.asset.symbol, funds.get(held.asset.symbol)! + held.atoms);
    }
    // Sweep/release above removed expired orders and our own un-scoped leased quotes. Keep manual orders of the maker
    // (expires_at IS NULL) alongside other owners' orders so the ladder never crosses them without hydrating a book copy.
    const bestBid = new Map<string, bigint>();
    const bestAsk = new Map<string, bigint>();
    for (const row of this.store.db.query<{ market: string; side: string; price: string }, [string]>(
      "SELECT market, side, price FROM exchange_orders WHERE status='open' AND (owner<>? OR expires_at IS NULL)",
    ).all(this.owner)) {
      if (scope && !scope.has(row.market)) continue;
      const price = BigInt(row.price);
      const target = row.side === 'buy' ? bestBid : bestAsk;
      const prev = target.get(row.market);
      if (prev === undefined || (row.side === 'buy' ? price > prev : price < prev)) target.set(row.market, price);
    }
    const level = (side: string, price: bigint, amount: bigint) => [side, price, amount].join('|');
    // An order that nobody touched and that the new ladder asks for again keeps its place in the queue.
    const untouched = Map.groupBy(open.filter(row => row.amount === row.remaining), row => row.market);
    const keep = new Set<string>();
    const replace = new Set<string>();
    const quotes: OrderInput[] = [];
    const markets = new Map(scope && this.cycle?.markets);
    for (const pair of plan.pairs) {
      if (scope && !scope.has(pair.market.id)) continue;
      const { id, base, quote } = pair.market;
      const best = (side: 0 | 1) => {
        const top = (side === 0 ? bestBid : bestAsk).get(id);
        return top !== undefined ? units(top, quote) : undefined;
      };
      const next = [...this.shape(pair, 'buy', funds, best(1)), ...this.shape(pair, 'sell', funds, best(0))];
      markets.set(id, { mid: pair.mid, count: next.length });
      const standing = new Map(
        untouched.get(id)?.map(row => [level(row.side, BigInt(row.price), BigInt(row.amount)), row.id]),
      );
      const fresh = next.filter(order => {
        const same = standing.get(level(order.side, atoms(order.price, quote), atoms(order.amount, base)));
        if (same) keep.add(same);
        return !same;
      });
      const kept = next.length - fresh.length;
      if (!fresh.length && kept === (openByMarket.get(id)?.length ?? 0)) continue;
      replace.add(id);
      quotes.push(...fresh);
    }
    if (replace.size) this.exchange.replaceQuotes(this.owner, quotes, plan.expiresAt, replace, keep);
    return { markets, expiresAt: plan.expiresAt };
  }

  private refresh(plan: Plan, now: number): Cycle {
    const cycle = this.cycle;
    // A market that left the plan must lose its quotes, never have their lease renewed.
    const same = plan.pairs.length === cycle?.markets.size && plan.pairs.every(p => cycle.markets.has(p.market.id));
    if (!cycle || !same || now >= cycle.expiresAt) return this.quote(plan, undefined);
    const current = this.store.db
      .query<{ market: string; n: number }, [string]>(
        "SELECT market, COUNT(*) AS n FROM exchange_orders WHERE owner=? AND status='open' AND expires_at IS NOT NULL GROUP BY market",
      )
      .all(this.owner);
    const counts = new Map(current.map(row => [row.market, row.n]));
    const changed = new Set<string>();
    for (const { market, mid } of plan.pairs) {
      const prev = cycle.markets.get(market.id);
      if (prev?.mid !== mid || prev.count !== counts.get(market.id)) changed.add(market.id);
    }
    // Only replace markets with a changed mark or consumed levels.
    const expiresAt = cycle.expiresAt - now < 10_000 ? plan.expiresAt : Math.min(plan.expiresAt, cycle.expiresAt);
    if (expiresAt !== cycle.expiresAt) this.exchange.renewQuotes(this.owner, expiresAt);
    return changed.size ? this.quote({ ...plan, expiresAt }, changed) : { markets: cycle.markets, expiresAt };
  }

  tick() {
    const db = this.store.db;
    const prices = this.feed(); // Never read the external marks file while holding the SQLite writer lock.
    try {
      this.cycle = this.exchange.tx.runOuter(() => {
        const now = Date.now();
        if (!db.query('UPDATE exchange_maker_lock SET deadline=? WHERE token=?').run(now + LOCK_TTL, this.token).changes)
          throw new Error('Market maker lease lost');
        const marks = validPlan(prices, this.store, now);
        const plan = marks && { ...marks, pairs: marks.pairs.filter(pair => this.listing.quoting(pair.market)) };
        if (!plan?.pairs.length) {
          this.exchange.replaceQuotes(this.owner, [], 0);
          return null;
        }
        return this.refresh(plan, now);
      });
    } catch (error) {
      if (error instanceof QuoteRefused) return 'waiting';
      throw error;
    }
    if (!this.cycle) return 'waiting';
    return [...this.cycle.markets.values()].some(p => p.count) ? 'quoting' : 'no liquidity';
  }

  stop() {
    const db = this.store.db;
    db.transaction(() => {
      if (db.query('DELETE FROM exchange_maker_lock WHERE token=?').run(this.token).changes)
        this.exchange.replaceQuotes(this.owner, [], 0);
    }).immediate();
  }
}

/**
 * In custody mode the maker never creates the ledger and never writes into one that has no entity pin. A maker
 * that started first (the store was deleted, the server not yet up) would otherwise leave a ledger with a
 * `bridge_mode` row and no pin, which every later Custody start refuses as unpinned.
 */
export function openMakerLedger(config: BridgeConfig): CustodyStore {
  if (config.mode === 'simulation') {
    mkdirSync(dirname(config.dbPath), { recursive: true });
    return new CustodyStore(config.dbPath);
  }
  assertPinnedCustodyLedger(config.dbPath);
  const store = new CustodyStore(config.dbPath, { create: false });
  try {
    store.requireBound(CUSTODY_ENTITY_PIN_KEY);
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}

export function startMarketMaker(env: Record<string, string | undefined> = process.env) {
  const config = bridgeConfig(env);
  const store = openMakerLedger(config);
  const maker = new MarketMaker(store, config, env);
  let state = '';
  const timer = setInterval(tick, INTERVAL);
  function stop() {
    clearInterval(timer);
    try {
      maker.stop();
    } finally {
      store.close();
    }
  }
  function tick() {
    try {
      const result = maker.tick();
      if (result !== state) console.info('Bridge market maker', config.mode, result);
      state = result;
    } catch (error) {
      // Another writer held the ledger for longer than the busy timeout. Quotes carry their own expiry: try again.
      if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') {
        console.warn('Bridge market maker waits for the ledger');
        return;
      }
      console.error('Stopping bridge market maker', error);
      stop();
      process.exit(1);
    }
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  tick();
}

if (import.meta.main) startMarketMaker();
