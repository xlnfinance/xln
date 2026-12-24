/** A bar of one cent for one pixel is long enough for any wallet. */
const FINEST = 0.01;

/** One shared USD scale, rounded up so the limiting bar fits its measured width. */
export function niceUsdPerPx(maxUsd: number, trackPx: number): number {
  const raw = Math.max(FINEST, maxUsd / trackPx);
  // A whole power stays exact below one dollar too: 10 ** -2 is not 0.01 in every engine.
  const magnitude = Number(`1e${Math.floor(Math.log10(raw))}`);
  for (const step of [1, 2, 5, 10]) {
    if (step * magnitude >= raw) return step * magnitude;
  }
  throw new Error('BAR_SCALE_INVALID');
}
