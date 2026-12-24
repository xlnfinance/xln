import { expect, test } from 'bun:test';
import { niceUsdPerPx } from './bar-scale';

test('growing balances reduce every bar by the same scale', () => {
  expect(niceUsdPerPx(10_000, 500)).toBe(20);
  expect(niceUsdPerPx(20_000, 500)).toBe(40);
});
test('a wallet of a few cents has a scale too, and the steps are exact', () => {
  expect(niceUsdPerPx(50, 500)).toBe(0.1);
  expect(niceUsdPerPx(60, 500)).toBe(0.12);
  expect(niceUsdPerPx(0.01, 500)).toBe(0.01);
});
test('a narrower track refits the same balance', () => {
  expect(niceUsdPerPx(10_000, 300)).toBe(40);
  expect(niceUsdPerPx(10_000, 500)).toBe(20);
});
test('large balances cannot hit the manual scale ceiling and run off screen', () => {
  const scale = niceUsdPerPx(1_000_000, 300);
  expect(scale).toBe(4_000);
  expect(1_000_000 / scale).toBeLessThanOrEqual(300);
});
