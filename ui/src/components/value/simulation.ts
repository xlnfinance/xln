import type { Lane } from '@xln/core/node/api/disputes/reading';
import { length } from './scale';
export { laneOf, type Lane } from '@xln/core/node/api/disputes/reading';

/** Collateral, then the Reserve of the debtor, then the debt. */
export const STEPS = 3;

const STILL = 1_000_000;
/** How far step `index` has come at this time: 0 before it, 1 after it, with a soft start and end. */
const done = (time: number, index: number): number => {
  const t = Math.min(1, Math.max(0, time - index));
  return t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
};
/** The exact amount before and after a step, and a share of it on the way. */
const part = (amount: bigint, share: number) => (amount * BigInt(Math.round(share * STILL))) / BigInt(STILL);

/** What each place holds at a moment. At a whole step the amounts are exact. */
export function laneAt(lane: Lane, time: number) {
  const [split, paying, owing] = [done(time, 0), done(time, 1), done(time, 2)];
  const paid = part(lane.paid, paying);
  const debt = part(lane.debt, owing);
  return {
    left: lane.mine + lane.theirs - part(lane.mine, split) - part(lane.theirs, split) + lane.short - paid - debt,
    mine: part(lane.mine, split) + (lane.weOwe ? -paid : paid),
    theirs: part(lane.theirs, split) + (lane.weOwe ? paid : -paid),
    debt,
  };
}

type Piece = Readonly<{ id: string; kind: 'secured' | 'theirs' | 'risk' | 'owe'; x: number; y: number; width: number; opacity: number }>;

/** The same moment as pieces on the ruler of the screen. Rows: the Account, my Reserve, their Reserve, the debt. */
export function piecesOf(lane: Lane, time: number, weight: bigint, perPixel: bigint): Piece[] {
  const px = (amount: bigint) => length(amount * weight, perPixel);
  const [split, paying, owing] = [done(time, 0), done(time, 1), done(time, 2)];
  const between = (from: number, to: number, share: number) => from + (to - from) * share;
  const claim = lane.weOwe ? 'owe' : 'risk';
  const [debtor, creditor] = lane.weOwe ? ([1, 2] as const) : ([2, 1] as const);
  const collateral = px(lane.mine + lane.theirs);
  const pieces: Array<Piece & { amount: bigint }> = [
    { id: 'mine', amount: lane.mine, kind: 'secured', x: 0, y: split, opacity: 1, width: px(lane.mine) },
    { id: 'theirs', amount: lane.theirs, kind: 'theirs', x: between(px(lane.mine), 0, split), y: 2 * split, opacity: 1, width: px(lane.theirs) },
    // The claim that the Reserve pays goes out while the money itself comes over.
    { id: 'claim', amount: lane.paid, kind: claim, x: collateral, y: 0, opacity: 1 - paying, width: px(lane.paid) },
    {
      id: 'paid', amount: lane.paid, kind: lane.weOwe ? 'theirs' : 'secured', width: px(lane.paid), opacity: between(0.35, 1, paying),
      x: between(0, px(lane.weOwe ? lane.theirs : lane.mine), paying), y: between(debtor, creditor, paying),
    },
    { id: 'debt', amount: lane.debt, kind: claim, x: between(collateral + px(lane.paid), 0, owing), y: 3 * owing, opacity: 1, width: px(lane.debt) },
  ];
  return pieces.flatMap(({ amount, ...piece }) => (amount > 0n ? [{ ...piece, width: Math.max(2, piece.width) }] : []));
}
