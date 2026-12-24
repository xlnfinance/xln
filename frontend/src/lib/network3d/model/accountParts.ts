/**
 * One account in one token as a row of parts between its two banks, Left to Right:
 *
 *   credit Left may still use · Left's collateral · Right owes Left  |Δ|  Left owes Right · Right's collateral · credit Right may still use
 *
 * Every amount is the canonical `deriveDelta(delta, true)` of the account; nothing here computes money.
 */
import type { Delta, XLNModule } from '@xln/core/node/api/public/runtime-module';

export type AccountPart = {
  kind: 'collateral' | 'owed' | 'credit';
  /** Whose side of the marker Δ the part is on. */
  side: 'left' | 'right';
  /** Promised to a payment that has not finished. It still belongs to its side. */
  held: boolean;
  amount: bigint;
};

type LeftPerspective = Pick<
  ReturnType<XLNModule['deriveDelta']>,
  'outOwnCredit' | 'outCollateral' | 'outPeerCredit' | 'inOwnCredit' | 'inCollateral' | 'inPeerCredit'
>;

/** `parts` start at the marker. A hold is always the money next to it: that is what would move. */
const splitHold = (side: AccountPart['side'], parts: Array<[AccountPart['kind'], bigint]>, hold: bigint): AccountPart[] => {
  let unassigned = hold;
  return parts.flatMap(([kind, amount]) => {
    const held = amount < unassigned ? amount : unassigned;
    unassigned -= held;
    return [
      { kind, side, held: true, amount: held },
      { kind, side, held: false, amount: amount - held },
    ].filter((part) => part.amount > 0n);
  });
};

export const accountParts = (
  account: LeftPerspective,
  holds: Pick<Delta, 'leftHold' | 'rightHold'>,
): { left: AccountPart[]; right: AccountPart[] } => ({
  left: splitHold('left', [['owed', account.outPeerCredit], ['collateral', account.outCollateral], ['credit', account.outOwnCredit]], holds.leftHold).reverse(),
  right: splitHold('right', [['owed', account.inOwnCredit], ['collateral', account.inCollateral], ['credit', account.inPeerCredit]], holds.rightHold),
});
