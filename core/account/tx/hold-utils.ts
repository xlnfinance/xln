import type { Delta } from '../../types/account';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';

export type HoldSide = 'left' | 'right';

export function getHold(delta: Delta, side: HoldSide): bigint {
  return side === 'left' ? delta.leftHold : delta.rightHold;
}

export function addHold(delta: Delta, side: HoldSide, amount: bigint): string | undefined {
  if (amount < 0n) return `HOLD_ADD_NEGATIVE:${side} amount=${amount}`;
  const currentHold = getHold(delta, side);
  const nextHold = currentHold + amount;
  // Distinct signed obligations share one uint256 hold. Available credit plus
  // collateral may exceed that representation even when this amount fits.
  if (nextHold > UINT256_MAX) {
    return `HOLD_ADD_OVERFLOW:${side} hold=${currentHold} amount=${amount}`;
  }
  if (side === 'left') delta.leftHold = nextHold;
  else delta.rightHold = nextHold;
  return undefined;
}

export function releaseHold(
  delta: Delta,
  side: HoldSide,
  amount: bigint,
  formatUnderflow: (currentHold: bigint, releaseAmount: bigint) => string,
): string | undefined {
  if (amount < 0n) return `HOLD_RELEASE_NEGATIVE:${side} amount=${amount}`;
  const currentHold = getHold(delta, side);
  if (currentHold < amount) return formatUnderflow(currentHold, amount);
  const nextHold = currentHold - amount;
  if (side === 'left') delta.leftHold = nextHold;
  else delta.rightHold = nextHold;
  return undefined;
}
