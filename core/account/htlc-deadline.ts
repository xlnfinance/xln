import { ASYNC_PAYMENT_EXPIRY_MS } from '../types/finance/payment';
import { HTLC, HTLC_ENFORCEMENT_RESERVE_MS, resolveHtlcTimingProfile } from '../config/constants';

export const maxHtlcHorizonMs = (chainId?: number): number => {
  const { minTimelockDeltaMs, enforcementReserveMs } = resolveHtlcTimingProfile(chainId);
  return ASYNC_PAYMENT_EXPIRY_MS + HTLC.MAX_HOPS * minTimelockDeltaMs + enforcementReserveMs + minTimelockDeltaMs;
};

// One day plus the full routing ladder and recipient enforcement/transit reserve.
export const MAX_HTLC_HORIZON_MS = ASYNC_PAYMENT_EXPIRY_MS + HTLC.MAX_HOPS * HTLC.MIN_TIMELOCK_DELTA_MS + HTLC_ENFORCEMENT_RESERVE_MS + HTLC.MIN_TIMELOCK_DELTA_MS;

export type HtlcEnforcementClock = Readonly<{
  timestamp: number;
  jHeight: number;
}>;

type HtlcDeadline = Readonly<{
  timelock: bigint;
  revealBeforeHeight: number;
}>;

/** An HTLC is active only while the Entity timestamp is strictly before its timelock. */
export const isHtlcTimelockExpired = (entityTimestamp: number, timelock: bigint): boolean =>
  BigInt(entityTimestamp) >= timelock;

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
): boolean => isHtlcTimelockExpired(clock.timestamp, deadline.timelock);
