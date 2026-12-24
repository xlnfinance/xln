import { ASYNC_PAYMENT_EXPIRY_MS } from '../types/finance/payment';
import { HTLC, resolveHtlcTimingProfile } from '../config/constants';

/** The most time that an Instant payment can still have. A 24 hour payment keeps more at every hop. */
export const maxInstantWindowMs = (chainId?: number): number => {
  const { minTimelockDeltaMs, enforcementReserveMs } = resolveHtlcTimingProfile(chainId);
  return HTLC.MAX_HOPS * minTimelockDeltaMs + enforcementReserveMs + minTimelockDeltaMs;
};

export const maxHtlcHorizonMs = (chainId?: number): number => ASYNC_PAYMENT_EXPIRY_MS + maxInstantWindowMs(chainId);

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
