/** A bar of one cent for one pixel is long enough for any wallet. */
const FINEST = 0.01;

/** One shared USD scale, rounded up so the limiting bar fits its measured width. */
export function niceUsdPerPx(maxUsd: number, trackPx: number): number {
  const raw = Math.max(FINEST, maxUsd / trackPx);
  // A whole power stays exact below one dollar too: 10 ** -2 is not 0.01 in every engine.
  const magnitude = Number(`1e${Math.floor(Math.log10(raw))}`);
  // Close steps keep the longest bar long, and still every payment does not move all bars.
  for (const step of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    const scale = Number((step * magnitude).toPrecision(2));
    if (scale >= raw) return scale;
  }
  throw new Error('BAR_SCALE_INVALID');
}
