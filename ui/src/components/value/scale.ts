import { LONG_PX, roundStep } from '../../runtime/bar-scale';
import { USD_UNIT, valueAt, type Position } from '../rcpan/position';

export type PartKind = 'secured' | 'risk' | 'owe' | 'theirs' | 'room';
export type Part = Readonly<{ kind: PartKind; amount: bigint; from: number; to: number }>;
export type Notch = Readonly<{ value: bigint; x: number; long: boolean }>;

/** The order of `Position.parts`: what can leave, then the balance mark, then what can arrive. */
const LINE = ['room', 'secured', 'risk', 'owe', 'theirs', 'room'] as const satisfies readonly PartKind[];
const SMALLEST = 2;
/** With a scale that a person has set, the long notches are at least this far apart. */
const LONG_NOTCH = 50n;
const NOTCHES_IN_LONG = 10n;

const stepBelow = (step: bigint) => {
  for (let lower = 1n, next = 2n; ; lower = next, next = roundStep(next + 1n, USD_UNIT)) if (next >= step) return lower;
};

const MICRO = 1_000_000;
const micros = (usdPerPx: number) => BigInt(Math.max(1, Math.round(usdPerPx * MICRO)));
export const unitsPerPixel = (usdPerPx: number) => (micros(usdPerPx) * USD_UNIT) / BigInt(MICRO);
/** One press on the legend: the long notch is worth the next step, more or less. */
export const nextScale = (usdPerPx: number, wider: boolean) => {
  const long = unitsPerPixel(usdPerPx) * BigInt(LONG_PX);
  return length(wider ? roundStep(long + 1n, USD_UNIT) : stepBelow(long), USD_UNIT) / LONG_PX;
};

/** Exact money to pixels. Only here an amount becomes a number that is not exact. */
export const length = (value: bigint, perPixel: bigint) => Number((value * 1000n) / perPixel) / 1000;

export const longStep = (perPixel: bigint) => roundStep(perPixel * LONG_NOTCH, USD_UNIT);

/** What a closed bar shows to the right of zero, and to the left. */
export const barAssets = (row: Position) => valueAt(row.parts, 1) + valueAt(row.parts, 2) + row.holdIn;
export const barDebt = (row: Position) => valueAt(row.parts, 3);
/** What a closed bar is long for: money and debt. Unused credit is a permission, and it is added only where the person has asked to see it. */
export const barMoney = (row: Position) => barAssets(row) + barDebt(row);

export type OnRuler = Readonly<{ assets: bigint; debt: bigint; width: number }>;
export const mostDebt = (bars: readonly OnRuler[]) => bars.reduce((most, { debt }) => (debt > most ? debt : most), 0n);

/** Dollars for one pixel with which every bar of the screen fits. All of them have zero at one place, right of the largest debt. */
export const fit = (bars: readonly OnRuler[]) => {
  const debt = mostDebt(bars);
  return bars.reduce((most, { assets, width }) => {
    const usd = Number(((assets + debt) * BigInt(MICRO)) / USD_UNIT) / MICRO;
    return Math.max(most, usd / Math.max(1, width));
  }, 0);
};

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
 * A closed bar: what you owe lies left of zero, secured and at risk lie right of it, so a debt never looks like more money.
 * A part that is too small to see gets two pixels from the largest one, and the whole stays exact.
 */
export function closedBar(row: Position, perPixel: bigint): Part[] {
  const owe = barDebt(row);
  const debt: Part[] = owe > 0n ? [{ kind: 'owe', amount: owe, from: -Math.max(SMALLEST, length(owe, perPixel)), to: 0 }] : [];
  return [...debt, ...assetParts(row, perPixel)];
}

function assetParts(row: Position, perPixel: bigint): Part[] {
  const parts = ([1, 2] as const)
    .map(i => ({ kind: LINE[i], amount: valueAt(row.parts, i) }))
    .filter(part => part.amount > 0n);
  const [first, second] = parts;
  if (!first) return [];
  const whole = Math.max(SMALLEST, length(parts.reduce((sum, part) => sum + part.amount, 0n), perPixel));
  if (!second) return [{ ...first, from: 0, to: whole }];
  const largest = first.amount >= second.amount ? first : second;
  if (whole < SMALLEST * 3) return [{ ...largest, from: 0, to: whole }];
  const other = Math.max(SMALLEST, length((largest === first ? second : first).amount, perPixel));
  const border = largest === first ? whole - other : other;
  return [{ ...first, from: 0, to: border }, { ...second, from: border, to: whole }];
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
