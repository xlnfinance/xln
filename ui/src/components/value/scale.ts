import { USD_UNIT, valueAt, type Position } from '../rcpan/position';

export type PartKind = 'secured' | 'risk' | 'owe' | 'theirs' | 'room';
export type Part = Readonly<{ kind: PartKind; amount: bigint; from: number; to: number }>;
export type Notch = Readonly<{ value: bigint; x: number; long: boolean }>;

/** The order of `Position.parts`: what can leave, then the balance mark, then what can arrive. */
const LINE = ['room', 'secured', 'risk', 'owe', 'theirs', 'room'] as const satisfies readonly PartKind[];
const SMALLEST = 2;
/** At the end of the longest bar stays this much for the line of unused credit. */
const CREDIT_ROOM = 24;
/** The long notches, and so the legend, are at least this far apart. */
const LONG_NOTCH = 50n;
const NOTCHES_IN_LONG = 10n;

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
/** One press on the legend: the next round scale, wider or finer. */
export const nextScale = (usdPerPx: number, wider: boolean) =>
  Number(wider ? roundStep(micros(usdPerPx) + 1n) : stepBelow(micros(usdPerPx))) / MICRO;

/** Exact money to pixels. Only here an amount becomes a number that is not exact. */
export const length = (value: bigint, perPixel: bigint) => Number((value * 1000n) / perPixel) / 1000;

export const longStep = (perPixel: bigint) => roundStep(perPixel * LONG_NOTCH);

/** What a closed bar is long for: money and debt. Unused credit is a permission and never sets the scale. */
export const barMoney = (row: Position) => valueAt(row.parts, 1) + valueAt(row.parts, 2) + valueAt(row.parts, 3) + row.holdIn;

/** Dollars for one pixel with which every bar of the screen fits. */
export const fit = (bars: ReadonlyArray<{ money: bigint; width: number }>) =>
  bars.reduce((most, { money, width }) => {
    const usd = Number((money * BigInt(MICRO)) / USD_UNIT) / MICRO;
    return Math.max(most, usd / Math.max(CREDIT_ROOM, width - CREDIT_ROOM));
  }, 0);

/** Round amounts from the left end of a bar: the same dollars on every bar of the screen. */
export function notches(perPixel: bigint, end: number): Notch[] {
  const short = longStep(perPixel) / NOTCHES_IN_LONG;
  const found: Notch[] = [];
  for (let n = 1n; ; n += 1n) {
    const x = length(n * short, perPixel);
    // The round ends of the bar stay whole.
    if (x > end - 3) return found;
    if (x >= 3) found.push({ value: n * short, x, long: n % NOTCHES_IN_LONG === 0n });
  }
}

/**
 * A closed bar: secured, at risk, you owe, from the left edge of the column, so that all bars can be compared.
 * A part that is too small to see gets two pixels from the largest one, and the whole stays exact.
 */
export function closedBar(row: Position, perPixel: bigint): Part[] {
  const parts = ([1, 2, 3] as const)
    .map(i => ({ kind: LINE[i], amount: valueAt(row.parts, i) }))
    .filter(part => part.amount > 0n);
  const largest = parts.toSorted((a, b) => (a.amount < b.amount ? 1 : -1))[0];
  if (!largest) return [];
  const whole = Math.max(SMALLEST, length(parts.reduce((sum, part) => sum + part.amount, 0n), perPixel));
  if (whole < SMALLEST * (parts.length + 1)) return [{ ...largest, from: 0, to: whole }];
  const others = parts.filter(part => part !== largest).reduce((sum, part) => sum + Math.max(SMALLEST, length(part.amount, perPixel)), 0);
  let at = 0;
  return parts.map(part => {
    const from = at;
    at += part === largest ? whole - others : Math.max(SMALLEST, length(part.amount, perPixel));
    return { ...part, from, to: at };
  });
}

/**
 * The opened bar: the whole line of one position, from the last unit that the person may owe to the last unit
 * that the person may be owed, with zero and the mark of the balance. It fills its width, whatever the screen shows.
 */
export function openedBar(row: Position, width: number) {
  const span = row.parts.reduce((sum, part) => sum + part, 0n);
  if (span === 0n) return null;
  const low = -(valueAt(row.parts, 0) + valueAt(row.parts, 3));
  const x = (value: bigint) => (Number(((value - low) * 1_000_000n) / span) / 1_000_000) * width;
  let at = low;
  const parts = LINE.flatMap((kind, index): Part[] => {
    const amount = valueAt(row.parts, index);
    const from = x(at);
    at += amount;
    return amount === 0n ? [] : [{ kind, amount, from, to: x(at) }];
  });
  return { low, high: low + span, zero: x(0n), balance: x(row.signed), parts };
}
