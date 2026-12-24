import { expect, test } from 'bun:test';
import { deriveDisputeTokenFinalization } from '@xln/core/protocol/dispute/finalization';
import { laneAt, laneOf, piecesOf, STEPS } from './simulation';

const settled = (collateral: bigint, allocation: bigint, leftReserve = 0n, rightReserve = 0n) =>
  deriveDisputeTokenFinalization({ tokenId: 1, collateral, ondelta: 0n, offdelta: allocation, leftReserve, rightReserve });
const cases = [
  ['full collateral', settled(300n, 210n)],
  ['zero collateral and a debt', settled(0n, -500n, 120n)],
  ['the Reserve pays it all', settled(300n, 450n, 0n, 200n)],
  ['collateral, Reserve and debt', settled(300n, 1_000n, 7n, 200n)],
] as const;

test.each(cases)('%s: the last picture is the settled dispute for both sides', (_name, result) => {
  for (const isLeft of [true, false]) {
    const [me, them] = isLeft ? (['left', 'right'] as const) : (['right', 'left'] as const);
    const lane = laneOf(result, isLeft);
    const debt = result.newDebt.leftToRight + result.newDebt.rightToLeft;
    expect(laneAt(lane, STEPS)).toEqual({
      left: 0n, debt,
      mine: result.after.reserves[me] - result.before.reserves[me],
      theirs: result.after.reserves[them] - result.before.reserves[them],
    });
    if (debt > 0n) expect(lane.weOwe).toBe(result.newDebt.leftToRight > 0n === isLeft);
    expect(laneAt(lane, 0)).toEqual({ left: lane.mine + lane.theirs + lane.short, mine: 0n, theirs: 0n, debt: 0n });
  }
});

test('every moment on the way keeps the sum, and both sides see one dispute', () => {
  for (const [, result] of cases) for (let time = 0; time <= STEPS; time += 0.05) {
    const lane = laneOf(result, true);
    const now = laneAt(lane, time);
    const other = laneAt(laneOf(result, false), time);
    // What the Reserves pay each other cancels out, and the claim that it pays is gone from the Account.
    const paid = lane.weOwe ? now.theirs - laneAt({ ...lane, paid: 0n, debt: 0n, short: 0n }, time).theirs : now.mine - laneAt({ ...lane, paid: 0n, debt: 0n, short: 0n }, time).mine;
    expect(now.left + now.mine + now.theirs + now.debt + paid).toBe(lane.mine + lane.theirs + lane.short);
    expect([other.mine, other.theirs, other.debt]).toEqual([now.theirs, now.mine, now.debt]);
  }
});

test('the pieces start as the bar and end in their own rows, on the ruler of the screen', () => {
  const lane = laneOf(settled(300n, 1_000n, 7n, 200n), true);
  const at = (time: number) => piecesOf(lane, time, 10n, 100n).map(({ id, x, y, width, opacity }) => [id, x, y, width, opacity]);
  expect(at(0)).toEqual([['mine', 0, 0, 30, 1], ['claim', 30, 0, 20, 1], ['paid', 0, 2, 20, 0.35], ['debt', 50, 0, 50, 1]]);
  expect(at(STEPS)).toEqual([['mine', 0, 1, 30, 1], ['claim', 30, 0, 20, 0], ['paid', 30, 1, 20, 1], ['debt', 0, 3, 50, 1]]);
});
