/** On the ruler of the wallet a long notch is this many pixels from the next one, whatever it is worth. */
export const LONG_PX = 80;
const MICRO = 1_000_000;

/**
 * What a long notch may be worth: 1, 2, 5, 10 dollars, and from 25 on always twice the one before: 25, 50, 100, 200, 400 ...
 * `dollar` says in which units the amounts are. Below a dollar the steps are 1, 2 and 5 times a power of ten of a unit.
 */
export function roundStep(atLeast: bigint, dollar: bigint): bigint {
  if (atLeast > 10n * dollar) {
    let step = 25n * dollar;
    while (step < atLeast) step *= 2n;
    return step;
  }
  for (let power = 1n; ; power *= 10n) {
    for (const step of [1n, 2n, 5n]) if (step * power >= atLeast) return step * power;
  }
}

/** One shared USD scale, rounded up so the limiting bar fits its measured width. Payments grow the bars, and only a doubling moves the ruler. */
export function niceUsdPerPx(maxUsd: number, trackPx: number): number {
  const long = Math.max(1, (maxUsd / trackPx) * LONG_PX);
  // Twelve digits: the noise of a division must not take the next step.
  return Number(roundStep(BigInt(Math.ceil(Number((long * MICRO).toPrecision(12)))), BigInt(MICRO))) / MICRO / LONG_PX;
}
