import { ASYNC_PAYMENT_EXPIRY_MS } from '../types/finance/payment';
import { HTLC, resolveHtlcTimingProfile } from '../config/constants';

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const safeValueType = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

const assertNonNegativeSafeInteger = (value: unknown, label: string): number => {
  if (typeof value !== 'number') {
    throw new TypeError(`${label} must be a non-negative safe integer (got ${safeValueType(value)})`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer (got ${value})`);
  }
  return value;
};

const assertNonNegativeBigInt = (value: unknown, label: string): bigint => {
  if (typeof value !== 'bigint') {
    throw new TypeError(`${label} must be a non-negative bigint (got ${safeValueType(value)})`);
  }
  if (value < 0n) {
    throw new RangeError(`${label} must be a non-negative bigint (got ${value.toString()})`);
  }
  return value;
};

const assertPlainRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a non-null object (got ${safeValueType(value)})`);
  }
  return value as Record<string, unknown>;
};

export const maxHtlcHorizonMs = (chainId?: number): number => {
  if (chainId !== undefined) {
    assertNonNegativeSafeInteger(chainId, 'chainId');
  }
  const { minTimelockDeltaMs, enforcementReserveMs } = resolveHtlcTimingProfile(chainId);
  return ASYNC_PAYMENT_EXPIRY_MS + HTLC.MAX_HOPS * minTimelockDeltaMs + enforcementReserveMs + minTimelockDeltaMs;
};

export type HtlcEnforcementClock = Readonly<{
  timestamp: number;
  jHeight: number;
}>;

type HtlcDeadline = Readonly<{
  timelock: bigint;
  revealBeforeHeight: number;
}>;

/** An HTLC is active only while the Entity timestamp is strictly before its timelock. */
export const isHtlcTimelockExpired = (entityTimestamp: number, timelock: bigint): boolean => {
  const validTimestamp = assertNonNegativeSafeInteger(entityTimestamp, 'entityTimestamp');
  const validTimelock = assertNonNegativeBigInt(timelock, 'timelock');
  return BigInt(validTimestamp) >= validTimelock;
};

/**
 * One canonical predicate for both speculative admission and Account mutation.
 *
 * Parity with `ClauseEvaluator.applyPayment` (Solidity): on-chain HTLC
 * settlement checks `revealedUntilTimestamp` only and has no J-height expiry.
 * Counterexample prevented: on a chain producing blocks faster than its
 * configured `blockTimeMs`, expiring by `jHeight > revealBeforeHeight` let an
 * upstream payer cancel cooperatively before `timelock` while the downstream
 * lock remained enforceable on-chain. `revealBeforeHeight` stays on the lock
 * as routing/admission metadata, never an independent expiry trigger.
 */
export const isHtlcDeadlineExpired = (
  deadline: HtlcDeadline,
  clock: HtlcEnforcementClock,
): boolean => {
  const validDeadline = assertPlainRecord(deadline, 'deadline');
  const validClock = assertPlainRecord(clock, 'clock');
  if (!hasOwn(validDeadline, 'timelock')) {
    throw new TypeError('deadline must have own property timelock');
  }
  if (!hasOwn(validClock, 'timestamp')) {
    throw new TypeError('clock must have own property timestamp');
  }
  return isHtlcTimelockExpired(
    validClock['timestamp'] as number,
    validDeadline['timelock'] as bigint,
  );
};
