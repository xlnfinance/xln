import { expect, test } from 'bun:test';
import { catalog, lane } from '../../testing/account';
import { niceUsdPerPx } from '../../runtime/bar-scale';
import { accountPosition, addPositions, cashPosition, claimPosition, USD_UNIT, usdText, type Position } from '../rcpan/position';
import { fit, legendStep, nextScale, pixel, reach, roundStep, scaleOf, segments, ticks, tickStep, unitsPerPixel } from './scale';

const USDC = 1_000_000n;
const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(0.01);
const row = (terms: Parameters<typeof lane>[1], tokenId = 1, disputed = false) =>
  accountPosition({ tokens: [lane(tokenId, terms)], disputed }, catalog);
const held = row({ collateral: 450n * USDC, ondelta: 450n * USDC, offdelta: 100n * USDC, rightCreditLimit: 10_000n * USDC });
const debt = row({ offdelta: -15n * USDC, leftCreditLimit: 100n * USDC });
const weth = cashPosition(2, 10n ** 17n, 0n, catalog)!;

function screen(rows: Position[], width: number) {
  const plan = fit(rows.map(shown => ({ ...reach(shown), width })));
  return scaleOf(unitsPerPixel(niceUsdPerPx(plan.usdPerPx, 1)), plan, width);
}

test('steps are 1, 2 and 5 times a power of ten, up and down', () => {
  expect([1n, 2n, 3n, 5n, 6n, 11n, 21n, 51n, 999n].map(roundStep)).toEqual([1n, 2n, 5n, 5n, 10n, 20n, 50n, 100n, 1000n]);
  expect([1, 3.7, 0.5].map(scale => nextScale(scale, true))).toEqual([2, 5, 1]);
  expect([1, 3.7, 0.02].map(scale => nextScale(scale, false))).toEqual([0.5, 2, 0.01]);
});

test('equal length is equal value: an Account, a debt, WETH and the total have one ruler', () => {
  const total = addPositions([held, debt, weth]);
  const scale = screen([held, debt, weth, total], 1000);
  const length = (shown: Position) => segments(shown, scale).filter(part => part.kind !== 'room').reduce((sum, part) => sum + part.to - part.from, 0);
  near(length(held) / 550, length(debt) / 15);
  near(length(weth) / 250, length(debt) / 15);
  near(length(total), length(held) + length(debt) + length(weth));
});

test('the balance mark stands exactly the balance away from zero', () => {
  const total = addPositions([held, debt]);
  expect(total.signed).toBe(535n * USD_UNIT);
  const scale = screen([held, debt, total], 1000);
  for (const shown of [held, debt, total]) {
    const before = segments(shown, scale).filter(part => part.kind === 'room' || part.kind === 'secured' || part.kind === 'risk');
    const left = before.filter((part, i) => part.kind !== 'room' || i === 0).at(-1);
    expect(left).toBeDefined();
    near(pixel(scale, shown.signed) - scale.zero, Number(shown.signed / 10n ** 30n) / Number(scale.perPixel / 10n ** 30n));
  }
});

test('the parts add up to the whole line and touch each other', () => {
  for (const shown of [held, debt, addPositions([held, debt])]) {
    const parts = segments(shown, screen([held, debt], 800));
    expect(parts.reduce((sum, part) => sum + part.amount, 0n)).toBe(shown.parts.reduce((a, b) => a + b, 0n));
    parts.slice(1).forEach((part, i) => near(part.from, parts[i]!.to));
  }
});

test('all money fits the bar on every width, and unused credit never sets the scale', () => {
  const less = { ...held, parts: held.parts.with(5, 0n) };
  for (const width of [120, 343, 1032]) {
    const scale = screen([held, debt], width);
    expect(scale).toEqual(screen([less, debt], width));
    for (const part of [...segments(held, scale), ...segments(debt, scale)]) {
      if (part.kind === 'room') continue;
      expect(part.from).toBeGreaterThanOrEqual(0);
      expect(part.to).toBeLessThanOrEqual(width);
    }
  }
});

test('ticks are the same round amounts on every bar, and the legend is one of them', () => {
  for (const usdPerPx of [0.01, 0.2, 1, 2, 5, 3.7, 5000]) {
    const perPixel = unitsPerPixel(usdPerPx);
    const [phone, desktop] = [343, 1032].map(width => ticks(scaleOf(perPixel, { debt: 0n, credit: false }, width)));
    expect(desktop!.slice(0, phone!.length)).toEqual(phone!);
    desktop!.slice(1).forEach((tick, i) => {
      expect(tick.value - desktop![i]!.value).toBe(tickStep(perPixel));
      expect(tick.x - desktop![i]!.x).toBeGreaterThanOrEqual(7.99);
    });
    expect(legendStep(perPixel) % tickStep(perPixel)).toBe(0n);
    const length = Number((legendStep(perPixel) * 100n) / perPixel) / 100;
    expect(length).toBeGreaterThanOrEqual(56);
    expect(length).toBeLessThanOrEqual(140);
  }
});

test('zero stands on a whole tick, and a debt that a pinned scale cannot show leaves half the bar', () => {
  const plan = fit([{ ...reach(debt), width: 600 }]);
  const scale = scaleOf(unitsPerPixel(1), plan, 600);
  expect(ticks(scale).some(tick => tick.value === 0n && tick.level === 2 && tick.x === scale.zero)).toBe(true);
  expect(scaleOf(unitsPerPixel(0.01), plan, 600).zero).toBe(300);
});

test('a cent beside a million is a mark and says that it is no length', () => {
  const cent = cashPosition(1, 10_000n, 0n, catalog)!;
  const scale = screen([cashPosition(1, 1_000_000n * USDC, 0n, catalog)!, cent], 300);
  expect(segments(cent, scale)).toMatchObject([{ kind: 'secured', tiny: true, from: 0, to: 2 }]);
});

test('money on its way in takes part in the scale', () => {
  expect(reach(cashPosition(1, 10n * USDC, 5n * USDC, catalog)!).money).toBe(15n * USD_UNIT);
});

test('a frozen Account keeps its money and offers no credit', () => {
  const frozen = row({ collateral: 40n * USDC, ondelta: 40n * USDC, rightCreditLimit: 100n, leftCreditLimit: 9n }, 1, true);
  expect(frozen).toMatchObject({ parts: [0n, 40n * USD_UNIT, 0n, 0n, 0n, 0n], signed: 40n * USD_UNIT, out: 0n, incoming: 0n });
});

test('savings and loans join the total, and a token without a rate has no place on the ruler', () => {
  const claims = addPositions([claimPosition(1, 30n * USDC, catalog)!, claimPosition(1, -10n * USDC, catalog)!]);
  expect([claims.signed, claims.parts[2]!, claims.parts[3]!].map(usdText)).toEqual(['$20', '$30', '$10']);
  expect(cashPosition(4, 5n, 0n, catalog)).toBeNull();
  expect(row({ collateral: 5n, ondelta: 5n }, 4).signed).toBe(0n);
});
