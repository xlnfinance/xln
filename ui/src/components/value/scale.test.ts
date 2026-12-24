import { expect, test } from 'bun:test';
import { catalog, lane } from '../../testing/account';
import { niceUsdPerPx } from '../../runtime/bar-scale';
import { accountPosition, addPositions, cashPosition, claimPosition, USD_UNIT, usdText, type Position } from '../rcpan/position';
import { barMoney, closedBar, fit, length, longStep, nextScale, notches, openedBar, roundStep, unitsPerPixel } from './scale';

const USDC = 1_000_000n;
const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(0.01);
const row = (terms: Parameters<typeof lane>[1], tokenId = 1, disputed = false) =>
  accountPosition({ tokens: [lane(tokenId, terms)], disputed }, catalog);
const held = row({ collateral: 450n * USDC, ondelta: 450n * USDC, offdelta: 100n * USDC, rightCreditLimit: 10_000n * USDC });
const debt = row({ offdelta: -15n * USDC, leftCreditLimit: 100n * USDC });
const weth = cashPosition(2, 10n ** 17n, 0n, catalog)!;
const total = addPositions([held, debt, weth]);

const scaleOf = (rows: Position[], width: number) =>
  unitsPerPixel(niceUsdPerPx(fit(rows.map(shown => ({ money: barMoney(shown), width }))), 1));
const end = (shown: Position, perPixel: bigint) => closedBar(shown, perPixel).at(-1)?.to ?? 0;

test('steps are 1, 2 and 5 times a power of ten, up and down', () => {
  expect([1n, 2n, 3n, 5n, 6n, 11n, 21n, 51n, 999n].map(roundStep)).toEqual([1n, 2n, 5n, 5n, 10n, 20n, 50n, 100n, 1000n]);
  expect([1, 3.7, 0.5].map(scale => nextScale(scale, true))).toEqual([2, 5, 1]);
  expect([1, 3.7, 0.02].map(scale => nextScale(scale, false))).toEqual([0.5, 2, 0.01]);
});

test('equal length is equal value for Accounts, a debt, WETH and the total', () => {
  const perPixel = scaleOf([held, debt, weth, total], 634);
  near(end(held, perPixel) / 550, end(debt, perPixel) / 15);
  near(end(weth, perPixel) / 250, end(debt, perPixel) / 15);
  near(end(total, perPixel), end(held, perPixel) + end(debt, perPixel) + end(weth, perPixel));
});

test('every closed bar starts at the left edge, its parts touch and add up to the money', () => {
  const perPixel = scaleOf([total], 634);
  for (const shown of [held, debt, weth, total]) {
    const parts = closedBar(shown, perPixel);
    expect(parts[0]!.from).toBe(0);
    parts.slice(1).forEach((part, i) => expect(part.from).toBe(parts[i]!.to));
    expect(parts.reduce((sum, part) => sum + part.amount, 0n)).toBe(barMoney(shown));
  }
  expect(closedBar(debt, perPixel).map(part => part.kind)).toEqual(['owe']);
  expect(closedBar(total, perPixel).map(part => part.kind)).toEqual(['secured', 'risk', 'owe']);
});

test('the longest bar fits every width, and unused credit never sets the scale', () => {
  const less = { ...held, parts: held.parts.with(5, 0n) };
  for (const width of [120, 343, 634, 1032]) {
    const perPixel = scaleOf([held, debt, total], width);
    expect(perPixel).toBe(scaleOf([less, debt, addPositions([less, debt, weth])], width));
    expect(end(total, perPixel)).toBeLessThanOrEqual(width - 24 + 0.01);
    expect(end(total, perPixel)).toBeGreaterThan((width - 24) * 0.75);
  }
});

test('a credit limit of any size moves no bar', () => {
  const [plain, open] = [1n, 1_000_000_000n].map(limit =>
    row({ collateral: 100n * USDC, ondelta: 100n * USDC, offdelta: 50n * USDC, rightCreditLimit: (50n + limit) * USDC, leftCreditLimit: limit * USDC }));
  expect(scaleOf([open!, weth], 634)).toBe(scaleOf([plain!, weth], 634));
  expect(closedBar(open!, scaleOf([open!], 634))).toEqual(closedBar(plain!, scaleOf([plain!], 634)));
});

test('notches are the same round amounts on every bar, and the legend is the long one', () => {
  for (const usdPerPx of [0.01, 0.2, 1, 1.2, 2, 5, 3.7, 5000]) {
    const perPixel = unitsPerPixel(usdPerPx);
    const [short, long] = [notches(perPixel, 200), notches(perPixel, 634)];
    expect(long.slice(0, short.length)).toEqual(short);
    expect(long.find(notch => notch.long)?.value).toBe(longStep(perPixel));
    long.slice(1).forEach((notch, i) => {
      expect(notch.value - long[i]!.value).toBe(longStep(perPixel) / 10n);
      expect(notch.x - long[i]!.x).toBeGreaterThanOrEqual(4.99);
    });
    expect(long.every(notch => notch.x >= 3 && notch.x <= 631)).toBe(true);
    expect(length(longStep(perPixel), perPixel)).toBeGreaterThanOrEqual(50);
    expect(length(longStep(perPixel), perPixel)).toBeLessThanOrEqual(125);
  }
});

test('a cent beside a million has two pixels, alone and as a part, and the whole stays exact', () => {
  const million = cashPosition(1, 1_000_000n * USDC, 0n, catalog)!;
  const cent = claimPosition(1, 10_000n, catalog)!;
  const perPixel = scaleOf([million], 300);
  expect(closedBar(cent, perPixel)).toMatchObject([{ kind: 'risk', from: 0, to: 2 }]);
  const [green, violet] = closedBar(addPositions([million, cent]), perPixel);
  near(violet!.to - violet!.from, 2);
  expect(violet!.to).toBe(length(1_000_000n * USD_UNIT, perPixel));
  expect(green!.to).toBe(violet!.from);
  expect(closedBar(row({}), perPixel)).toEqual([]);
});

test('money on its way in takes part in the scale', () => {
  expect(barMoney(cashPosition(1, 10n * USDC, 5n * USDC, catalog)!)).toBe(15n * USD_UNIT);
});

test('the opened bar runs from one limit to the other, and its mark stands at the balance', () => {
  for (const [shown, low, high] of [[held, 0n, 10_450n], [debt, -100n, 0n], [total, -100n, 10_700n]] as const) {
    const line = openedBar(shown, 1000)!;
    expect([line.low, line.high]).toEqual([low * USD_UNIT, high * USD_UNIT]);
    expect(line.parts.reduce((sum, part) => sum + part.amount, 0n)).toBe(line.high - line.low);
    expect(line.parts[0]!.from).toBe(0);
    near(line.parts.at(-1)!.to, 1000);
    near((line.balance - line.zero) / 1000, Number(shown.signed / USD_UNIT) / Number((line.high - line.low) / USD_UNIT));
  }
  expect(openedBar(row({}), 1000)).toBeNull();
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
