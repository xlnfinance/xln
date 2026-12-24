import type { OrderInput } from '../../exchange/exchange';
import type { Ladder, LevelPlan } from '../../exchange/exchange-maker-plan';
import { notional } from '../../exchange/exchange-model';
import { atoms, units } from '../../bridge/markets';

/** Orders on each side of every market. */
export const LEVELS = 20;
const BPS = 10_000n;
/** Half of the spread that our own quotes leave open, in basis points. Deep markets are tighter. */
const HALF_SPREAD: Record<string, bigint> = { BTC: 1n, SOL: 2n, XRP: 2n };

/** The same text always gives the same number from 0 to 9999, so a level looks the same each time we compute it. */
const noise = (text: string) => BigInt(Bun.hash(text)) % BPS;

/** About four basis points, rounded down to one digit: 98,200 gives 30 and 0.32 gives 0.0001. */
function step(midTicks: bigint) {
  const raw = (midTicks * 4n) / BPS;
  if (raw < 10n) return raw > 0n ? raw : 1n;
  const unit = 10n ** BigInt(raw.toString().length - 1);
  return (raw / unit) * unit;
}

const REFRESH = 30_000;

/**
 * Keeps the middle of a market for 30 seconds, unless the price moves by more than two levels. A ladder that follows
 * every tick of the source replaces some 700 orders a minute, and each of them is written to the ledger twice.
 */
export function calmLadder(shape: Ladder = testLadder, clock = Date.now): Ladder {
  const held = new Map<string, { mid: bigint; until: number }>();
  return (plan, side, funds, opposite) => {
    const { market, mid } = plan;
    const last = held.get(market.id);
    const moved = last ? (mid > last.mid ? mid - last.mid : last.mid - mid) : 0n;
    if (!last || clock() >= last.until || moved > 2n * step(last.mid / market.tick) * market.tick)
      held.set(market.id, { mid, until: clock() + REFRESH });
    return shape({ ...plan, mid: held.get(market.id)!.mid }, side, funds, opposite);
  };
}

/**
 * The book of our test market maker: uneven prices and sizes, as on a real exchange. Every level belongs to a fixed
 * point of the price axis and not to a distance from the middle. When the price moves by one step, one level goes
 * on each side and one comes. A ladder measured from the middle would replace all orders every ten seconds,
 * millions of rows a day in a ledger that keeps them.
 */
export function testLadder(
  { market, limit, mid }: LevelPlan,
  side: OrderInput['side'],
  funds: Map<string, bigint>,
  opposite?: string,
): OrderInput[] {
  const buying = side === 'buy';
  const { base, quote, lot, tick } = market;
  const gap = step(mid / tick);
  const half = ((mid / tick) * (HALF_SPREAD[base.symbol] ?? 4n)) / BPS;
  const edge = buying ? mid / tick - half : mid / tick + half;
  const bound = opposite === undefined ? null : atoms(opposite, quote) / tick;
  const asset = buying ? quote : base;
  const quotes: OrderInput[] = [];
  let free = funds.get(asset.symbol) ?? 0n;
  // One point beyond the edge first: its uneven part may still put it on our side.
  for (let point = edge / gap + (buying ? 1n : -1n); quotes.length < LEVELS && point > 0n; point += buying ? -1n : 1n) {
    const seed = `${market.id}|${gap}|${point}`;
    const ticks = point * gap + (gap * noise(seed)) / 16_000n;
    if (buying ? ticks > edge : ticks < edge) continue;
    if (bound !== null && (buying ? ticks >= bound : ticks <= bound)) continue;
    const price = ticks * tick;
    const shade = noise(seed + '|size');
    // 30 to 180 percent of an even share. One level in sixteen is three times as large.
    const share = ((limit / BigInt(LEVELS)) * (30n + (shade % 150n)) * (shade < 625n ? 3n : 1n)) / 100n;
    const lots = share / notional(market, lot, price) || 1n;
    const cost = buying ? notional(market, lots * lot, price) : lots * lot;
    // A smaller order here would change with every fill elsewhere. Leave the level out until the funds are back.
    if (cost > free) break;
    free -= cost;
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
  funds.set(asset.symbol, free);
  return quotes;
}
