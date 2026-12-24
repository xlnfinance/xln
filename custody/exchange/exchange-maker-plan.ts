import { readFileSync } from 'node:fs';
import type { BridgeConfig } from '../bridge/bridge-config';
import type { OrderInput } from './exchange';
import { notional } from './exchange-model';
import { ASSETS, MARKETS, atoms, getAsset, getMarket, units, type Market } from '../bridge/markets';
import type { CustodyStore } from '../store';

export const SIMULATION_ACCOUNT = '@simulation-mm';
const MAX_AGE = 30_000;
const usd = getAsset('USDC');
// An isolated local simulation. These prices exist only in the simulation process.
const DEMO_USD: Record<string, string> = {
  USDC: '1',
  USDT: '1',
  WETH: '2500',
  BTC: '98200',
  SOL: '170',
  XRP: '2.4',
  ZEC: '280',
  DOGE: '0.22',
  XMR: '360',
  ADA: '0.78',
  XLM: '0.32',
  BCH: '480',
  NEAR: '4',
  LTC: '100',
  TRX: '0.22',
};
function demoAmount(symbol: string, dollars: bigint) {
  const token = getAsset(symbol);
  return (dollars * 10n ** BigInt(usd.decimals + token.decimals)) / atoms(DEMO_USD[symbol], usd);
}

export function simulationInventory(asset: (typeof ASSETS)[number]) {
  return demoAmount(asset.symbol, asset.network === 'XLN' ? 750_000n : 150_000n);
}

export function seedSimulation(store: CustodyStore) {
  const seeded = store.db
    .query('INSERT OR IGNORE INTO service_state(key,value) VALUES(?,?)')
    .run('simulation_mm_seed', '1');
  if (!seeded.changes) return;
  for (const asset of ASSETS) {
    store.moveAvailable(SIMULATION_ACCOUNT, asset.tokenId, simulationInventory(asset));
  }
}

type Limit = { market: Market; limit: bigint };
export type LevelPlan = Limit & { mid: bigint };
type Prices =
  { source: 'simulation'; pairs: LevelPlan[] } | { source: 'custody'; timestamp: number; pairs: LevelPlan[] };
export type Feed = () => Prices | null;

function simulationFeed(): Feed {
  const pairs = MARKETS.map(market => ({
    market,
    limit: demoAmount(market.quote.symbol, 30_000n),
    mid:
      (atoms(DEMO_USD[market.base.symbol], usd) * 10n ** BigInt(market.quote.decimals)) /
      atoms(DEMO_USD[market.quote.symbol], usd),
  }));
  return () => ({ source: 'simulation', pairs });
}

function parseLimits(value: string, config: BridgeConfig): Limit[] {
  const data: unknown = JSON.parse(value);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid BRIDGE_MM_LIMITS');
  return Object.entries(data).map(([id, value]) => {
    const market = getMarket(id);
    if (!config.enabled.includes(market.base.symbol)) throw new Error('Market not enabled: ' + id);
    return { market, limit: atoms(value, market.quote) };
  });
}

function fresh(timestamp: number, now: number) {
  return Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= now && now - timestamp < MAX_AGE;
}

export function makerFeed(config: BridgeConfig, env: Record<string, string | undefined>): Feed {
  if (config.mode === 'simulation') return simulationFeed();
  const path = env['BRIDGE_MM_MARKS'];
  const limits = parseLimits(env['BRIDGE_MM_LIMITS'] ?? '{}', config);
  if (!path || !limits.length) throw new Error('BRIDGE_MM_MARKS and nonempty BRIDGE_MM_LIMITS required');
  return () => {
    try {
      const { timestamp, prices } = JSON.parse(readFileSync(path, 'utf8'));
      const pairs = limits.map(({ market, limit }) => ({ market, limit, mid: atoms(prices[market.id], market.quote) }));
      return { source: 'custody', timestamp, pairs };
    } catch {
      return null;
    }
  };
}

export function validPlan(prices: Prices | null, store: CustodyStore, now: number) {
  if (!prices) return null;
  if (prices.source === 'simulation') return { expiresAt: now + 300_000, pairs: prices.pairs };
  const poll = store.getStateNumber('native_last_poll');
  if (!fresh(poll, now) || !fresh(prices.timestamp, now)) return null;
  return { expiresAt: Math.min(prices.timestamp, poll) + MAX_AGE, pairs: prices.pairs };
}

/** The orders of one side of one market. `funds` is what the maker still has; what an order takes comes off it. */
export type Ladder = (
  plan: LevelPlan,
  side: OrderInput['side'],
  funds: Map<string, bigint>,
  opposite?: string,
) => OrderInput[];

const offsets = [15n, 23n, 35n, 52n, 80n, 120n];
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function ladder(
  { market, limit, mid }: LevelPlan,
  side: OrderInput['side'],
  funds: Map<string, bigint>,
  opposite?: string,
): OrderInput[] {
  const buying = side === 'buy';
  const { base, quote, lot, tick } = market;
  const asset = buying ? quote : base;
  const bound = opposite === undefined ? null : atoms(opposite, quote);
  const quotes: OrderInput[] = [];
  let previous = 0n,
    budget = limit;
  for (const [index, offset] of offsets.entries()) {
    const raw = mid * (buying ? 10_000n - offset : 10_000n + offset);
    const step = tick * 10_000n;
    let price = (buying ? raw / step : (raw + step - 1n) / step) * tick;
    if (previous && (buying ? price >= previous : price <= previous)) price = previous + (buying ? -tick : tick);
    previous = price;
    if (price <= 0n || (bound !== null && (buying ? price >= bound : price <= bound))) continue;
    const cost = notional(market, lot, price);
    const free = funds.get(asset.symbol) ?? 0n;
    const debit = buying ? cost : lot;
    const lots = min(free / debit, budget / BigInt(offsets.length - index) / cost);
    if (!lots) continue;
    budget -= lots * cost;
    funds.set(asset.symbol, free - lots * debit);
    quotes.push({
      market: market.id,
      side,
      amount: units(lots * lot, base),
      price: units(price, quote),
      timeInForce: 'GTC',
      postOnly: true,
      clientOrderId: crypto.randomUUID(),
    });
  }
  return quotes;
}
