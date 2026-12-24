import { USD_UNIT, valueAt, type Position } from '../rcpan/position';

/**
 * One ruler for the whole screen: `perPixel` exact dollar units are one pixel, on every bar.
 * `zero` is the pixel of no balance. Money of the person lies to the right of it and debts to the left.
 */
export type Scale = Readonly<{ perPixel: bigint; zero: number; width: number }>;
export type Tick = Readonly<{ value: bigint; x: number; level: 0 | 1 | 2 }>;
export type MoneyKind = 'secured' | 'risk' | 'owe';
export type Segment = Readonly<{
  kind: MoneyKind | 'theirs' | 'room';
  amount: bigint;
  from: number;
  to: number;
  /** Shorter than two pixels: the length is a mark, not a measure. */
  tiny: boolean;
}>;

/** The order of `Position.parts`: what can leave, then the balance mark, then what can arrive. */
const KINDS: readonly Segment['kind'][] = ['room', 'secured', 'risk', 'owe', 'theirs', 'room'];
const SMALLEST = 2;
/** Room for unused credit to run out at an end of the bar. */
const MARGIN = 16;
/** Ticks closer than this are a grey surface. */
const TICK_PITCH = 8n;
/** The piece of the legend is 56 to 140 pixels long. */
const LEGEND_LENGTH = 56n;

/** The next of 1, 2, 5, 10, 20, 50 ... units. */
export function roundStep(atLeast: bigint): bigint {
  for (let power = 1n; ; power *= 10n) {
    for (const step of [1n, 2n, 5n]) if (step * power >= atLeast) return step * power;
  }
}
const stepBelow = (step: bigint) => {
  for (let lower = 1n, next = 2n; ; lower = next, next = roundStep(next + 1n)) if (next >= step) return lower;
};

const MICRO = 1_000_000;
const micros = (usdPerPx: number) => BigInt(Math.max(1, Math.round(usdPerPx * MICRO)));
export const unitsPerPixel = (usdPerPx: number) => (micros(usdPerPx) * USD_UNIT) / BigInt(MICRO);
/** One step of the legend: the next round scale, wider or finer. */
export const nextScale = (usdPerPx: number, wider: boolean) =>
  Number(wider ? roundStep(micros(usdPerPx) + 1n) : stepBelow(micros(usdPerPx))) / MICRO;

export const tickStep = (perPixel: bigint) => roundStep(perPixel * TICK_PITCH);
export const legendStep = (perPixel: bigint) => roundStep(perPixel * LEGEND_LENGTH);

/** How far the money of one position reaches from zero. Unused credit is a permission and takes no part. */
export function reach(row: Position) {
  const held = valueAt(row.parts, 1) + valueAt(row.parts, 2);
  const arriving = row.signed + row.holdIn;
  return {
    debt: valueAt(row.parts, 3),
    money: held > arriving ? held : arriving,
    credit: valueAt(row.parts, 0) > 0n || valueAt(row.parts, 3) > 0n,
  };
}
export type Report = ReturnType<typeof reach> & { width: number };

/** What all bars of the screen need together: dollars for one pixel, and the space left of zero. */
export function fit(bars: readonly Report[]) {
  const debt = bars.reduce((most, bar) => (bar.debt > most ? bar.debt : most), 0n);
  const credit = bars.some(bar => bar.credit);
  // Zero stands on a whole tick, which takes up to 20 pixels more than the debt itself.
  const lost = (credit ? 2 : 1) * MARGIN + (debt > 0n ? 20 : 0);
  const usdPerPx = bars.reduce((most, bar) => {
    const usd = Number(((debt + bar.money) * BigInt(MICRO)) / USD_UNIT) / MICRO;
    return Math.max(most, usd / Math.max(40, bar.width - lost));
  }, 0);
  return { debt, credit, usdPerPx };
}

export function scaleOf(perPixel: bigint, { debt, credit }: { debt: bigint; credit: boolean }, width: number): Scale {
  const step = tickStep(perPixel);
  const left = Number((((debt + step - 1n) / step) * step * 1000n) / perPixel) / 1000;
  // A pinned scale can make a debt longer than the bar. It is cut then, and the balances stay in sight.
  return { perPixel, width, zero: Math.round(Math.min((credit ? MARGIN : 0) + left, width / 2)) };
}

/** Exact money to pixels. Only here an amount becomes a number that is not exact. */
export const pixel = ({ perPixel, zero }: Scale, value: bigint) => zero + Number((value * 1000n) / perPixel) / 1000;

/** Round amounts counted from zero: the same steps on every bar of the screen. */
export function ticks(scale: Scale): Tick[] {
  const step = tickStep(scale.perPixel);
  const pitch = Number((step * 1000n) / scale.perPixel) / 1000;
  const found: Tick[] = [];
  for (let n = -Math.floor(scale.zero / pitch); scale.zero + n * pitch <= scale.width - 1; n += 1) {
    const value = BigInt(n) * step;
    found.push({ value, x: pixel(scale, value), level: n % 10 === 0 ? 2 : n % 5 === 0 ? 1 : 0 });
  }
  return found;
}

/** The parts of a position in the order of the line. They touch, and may run out of the bar at both ends. */
export function segments(row: Position, scale: Scale): Segment[] {
  let at = -(valueAt(row.parts, 0) + valueAt(row.parts, 3));
  return row.parts.flatMap((amount, index) => {
    const kind = KINDS[index];
    if (!kind) throw new Error('VISUAL_VALUE_PART_UNKNOWN');
    const from = pixel(scale, at);
    at += amount;
    const to = pixel(scale, at);
    if (amount === 0n) return [];
    const tiny = to - from < SMALLEST;
    return [{ kind, amount, from, to: tiny ? from + SMALLEST : to, tiny }];
  });
}
