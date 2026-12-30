import { expect, test } from 'bun:test';
import { LONG_PX, niceUsdPerPx } from './bar-scale';

const worth = (maxUsd: number, trackPx: number) => niceUsdPerPx(maxUsd, trackPx) * LONG_PX;

test('from 25 dollars on the ruler only doubles', () => {
  expect([100, 300, 600, 1_000, 2_000, 3_000, 5_000].map(usd => worth(usd, 640))).toEqual([25, 50, 100, 200, 400, 400, 800]);
});
test('payments one after another double the ruler a few times and never move it otherwise', () => {
  const seen = Array.from({ length: 100 }, (_, i) => worth((i + 1) * 100, 640));
  expect([...new Set(seen)]).toEqual([25, 50, 100, 200, 400, 800, 1_600]);
  expect(seen).toEqual(seen.toSorted((a, b) => a - b));
});
test('a wallet of a few dollars has round steps too, and a dollar is the finest', () => {
  expect([0.01, 8, 16, 40, 80, 81].map(usd => worth(usd, 640))).toEqual([1, 1, 2, 5, 10, 25]);
});
test('a bar that fits exactly takes no further step', () => {
  expect(worth(200, 640)).toBe(25);
  expect(worth(200.01, 640)).toBe(50);
});
test('the longest bar fits every track, and a narrower one refits the same balance', () => {
  for (const usd of [3, 77, 499.85, 12_345, 1_000_000, 7e9]) for (const track of [120, 300, 634, 1_032]) {
    expect(usd / niceUsdPerPx(usd, track)).toBeLessThanOrEqual(track + 0.001);
  }
  expect(worth(10_000, 300)).toBe(2 * worth(10_000, 600));
});
