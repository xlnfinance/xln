import type { Delta } from '../../types/account';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';

export type HoldSide = 'left' | 'right';

const isHoldSide = (side: unknown): side is HoldSide => side === 'left' || side === 'right';

export function getHold(delta: Delta, side: HoldSide): bigint {
  if (!isHoldSide(side)) throw new Error(`HOLD_SIDE_INVALID:${typeof side}`);
  return side === 'left' ? delta.leftHold : delta.rightHold;
}

function ensureHoldAdd(side: HoldSide, amount: bigint): string | undefined {
  if (!isHoldSide(side)) return `HOLD_SIDE_INVALID:${typeof side}`;
  if (typeof amount !== 'bigint') return `HOLD_ADD_INVALID_AMOUNT:${side}`;
  if (amount < 0n) return `HOLD_ADD_NEGATIVE:${side} amount=${amount.toString()}`;
  return undefined;
}

export function addHold(delta: Delta, side: HoldSide, amount: bigint): string | undefined {
  const error = ensureHoldAdd(side, amount);
  if (error) return error;
  const currentHold = getHold(delta, side);
  if (typeof currentHold !== 'bigint' || currentHold < 0n) {
    return `HOLD_STATE_INVALID:${side}`;
  }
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

function ensureHoldRelease(
  delta: Delta,
  side: HoldSide,
  amount: bigint,
  formatUnderflow: (currentHold: bigint, releaseAmount: bigint) => string,
): string | undefined {
  if (!isHoldSide(side)) return `HOLD_SIDE_INVALID:${typeof side}`;
  if (typeof amount !== 'bigint') return `HOLD_RELEASE_INVALID_AMOUNT:${side}`;
  if (amount < 0n) return `HOLD_RELEASE_NEGATIVE:${side} amount=${amount.toString()}`;
  const currentHold = getHold(delta, side);
  if (typeof currentHold !== 'bigint' || currentHold < 0n) {
    return `HOLD_STATE_INVALID:${side}`;
  }
  if (currentHold < amount) return formatUnderflow(currentHold, amount);
  return undefined;
}

export function releaseHold(
  delta: Delta,
  side: HoldSide,
  amount: bigint,
  formatUnderflow: (currentHold: bigint, releaseAmount: bigint) => string,
): string | undefined {
  const error = ensureHoldRelease(delta, side, amount, formatUnderflow);
  if (error) return error;
  const nextHold = getHold(delta, side) - amount;
  if (side === 'left') delta.leftHold = nextHold;
  else delta.rightHold = nextHold;
  return undefined;
}
