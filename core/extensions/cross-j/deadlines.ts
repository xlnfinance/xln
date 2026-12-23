import { RESPONSE_SECONDS } from '../../account/config/dispute-config';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS, type UnixMs } from '../../protocol/units';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

// A protocol constant in seconds, never computed from operator settings: another poll or confirmation setting would
// split consensus or stop the replay of an open order.
export const CROSS_J_LEG_MARGIN = RESPONSE_SECONDS;

/**
 * An order trades until its expiry. The first day after it is for the paired close, the second for the reveal on the
 * source chain if the user stayed silent, the third for the port to the target chain.
 *
 * Neither day can be shortened below the time a transaction may need, nor shared. The Hub may reveal in the last second
 * of Source, and a user with less than a full day left on Target pays for nothing (`short_gap_loses` in
 * proofs/lean/CrossJ.lean).
 */
export const crossJDeadlines = (expiry: UnixMs): { source: UnixS; target: UnixS } => {
  const source = toUnixS(unixMsToUnixSFloor(expiry) + 2 * CROSS_J_LEG_MARGIN);
  return { source, target: toUnixS(source + CROSS_J_LEG_MARGIN) };
};

/**
 * When a filled order goes to the chain, in milliseconds: the Hub has the whole last day to publish. From here on it
 * reveals nothing to the user off chain: a user that keeps the Target half and ignores the Source half would be paid
 * for free. A claim that starts later than a full day before the deadline loses the same way (`late_claim_loses` in
 * proofs/lean/CrossJ.lean).
 */
export const crossJSourceClaimAt = (sourceDeadline: number): number => (sourceDeadline - CROSS_J_LEG_MARGIN) * 1_000;

/**
 * Whether it is too late to sign this pair. The Hub can publish the reveal before the user signs, so the user needs a
 * full day on Target after its signature, and Target ends one day after Source (`late_open_loses` in
 * proofs/lean/CrossJ.lean).
 */
export const isCrossJOpeningLate = (route: CrossJurisdictionSwapRoute, now: number): boolean =>
  route.sourcePull !== undefined && Math.floor(now / 1_000) > route.sourcePull.deadline;

const DAY_MS = 24 * 60 * 60 * 1_000;
/** No order lives longer. This bounds how many finished orders an Entity still has to keep. */
export const CROSS_J_MAX_ORDER_MS = 30 * DAY_MS;
/** How often a route that something still names is looked at again after its end. */
export const CROSS_J_ROUTE_RECHECK_MS = DAY_MS;

const EXPIRY_TOO_FAR = 'expiry is more than 30 days ahead';

/** Why no order with this expiry can open at `now`, or null. */
export const crossJExpiryError = (expiresAt: number | undefined, now: number): string | null => {
  if (expiresAt === undefined || !Number.isSafeInteger(expiresAt) || expiresAt < 1_000) return 'expiry invalid';
  if (expiresAt <= now) return 'expired';
  return expiresAt > now + CROSS_J_MAX_ORDER_MS ? EXPIRY_TOO_FAR : null;
};

/** From this moment, in milliseconds, no chain accepts a claim for the order. */
export const crossJRouteEnd = (route: CrossJurisdictionSwapRoute): number =>
  route.targetPull ? (route.targetPull.deadline + 1) * 1_000 : Number(route.expiresAt);

/** Why an Entity that does not know this order never starts to keep it, or null. */
export const crossJNewRouteError = (route: CrossJurisdictionSwapRoute, now: number): string | null => {
  if (now >= crossJRouteEnd(route)) return 'the order is over';
  return Number(route.expiresAt) > now + CROSS_J_MAX_ORDER_MS ? EXPIRY_TOO_FAR : null;
};

export const parseCrossJDeadlines = (route: Pick<CrossJurisdictionSwapRoute, 'expiresAt'>): { source: UnixS; target: UnixS } => {
  const expiry = route.expiresAt;
  if (typeof expiry !== 'number' || !Number.isSafeInteger(expiry) || expiry < 1000)
    throw haltRuntimeFailure('CROSS_J_DEADLINE_MISSING', 'CROSS_J_DEADLINE_MISSING');
  return crossJDeadlines(toUnixMs(expiry));
};

export const assertCrossJDeadlines = (route: CrossJurisdictionSwapRoute): void => {
  const deadlines = parseCrossJDeadlines(route);
  if (!route.sourcePull && !route.targetPull) return;
  const source = route.sourcePull?.deadline;
  const target = route.targetPull?.deadline;
  if (source !== deadlines.source || target !== deadlines.target || source + CROSS_J_LEG_MARGIN > target) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_ORDER', 'CROSS_J_DEADLINE_ORDER');
  }
};
