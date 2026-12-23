import { RESPONSE_SECONDS } from '../../account/config/dispute-config';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS } from '../../protocol/units';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

// A protocol constant in seconds, never computed from operator settings: another poll or confirmation setting would
// split consensus or stop the replay of an open order.
export const CROSS_J_LEG_MARGIN = RESPONSE_SECONDS;

const DAY_MS = 24 * 60 * 60 * 1_000;
/**
 * An order has no term of its own: no expiry field, no expiry status, no timer that closes it.
 *
 * There is one way to remove an order. The user asks the Hub, the Hub commands the orderbook and closes both Pulls. If
 * the Hub does not answer, the user starts a dispute, and the chain settles the Pulls. An expiry would only repeat this:
 * it cannot free a Pull that the peer signed, because just a new signature or the chain can do that, and it cannot stop
 * a Hub that ignores a cancel, because the same Hub would run the clock. It would add a field to sign, a status, wakes
 * and races around one moment, and protect nobody. A partially filled order is an order like any other.
 *
 * The deadlines below are not order terms. They tell the chain until when it accepts a reveal, and every Pull needs one.
 * Both follow from the time the user signed. The last day on the source chain is for the Hub's reveal, and one more day
 * on the target chain is for the user to carry it there.
 *
 * Neither day can be shortened below the time a transaction may need, nor shared. The Hub may reveal in the last second
 * of Source, and a user with less than a full day left on Target pays for nothing (`short_gap_loses` in
 * proofs/lean/CrossJ.lean).
 */
export const crossJDeadlines = (
  route: Pick<CrossJurisdictionSwapRoute, 'createdAt'>,
): { source: UnixS; target: UnixS } => {
  const { createdAt } = route;
  if (!Number.isSafeInteger(createdAt + 4 * CROSS_J_LEG_MARGIN * 1_000) || createdAt <= 0) {
    throw haltRuntimeFailure('CROSS_J_CREATED_AT_INVALID', 'CROSS_J_CREATED_AT_INVALID');
  }
  const source = toUnixS(unixMsToUnixSFloor(toUnixMs(createdAt)) + 3 * CROSS_J_LEG_MARGIN);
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
 * From the source claim on, the Hub may already be revealing its ratio on chain, so the order can neither open nor fill
 * any more. This limit belongs to the Pull. It closes nothing: a cancel still goes through the Hub, or a dispute.
 */
export const isCrossJSourceClaimDue = (route: Pick<CrossJurisdictionSwapRoute, 'createdAt'>, now: number): boolean =>
  now >= crossJSourceClaimAt(crossJDeadlines(route).source);

/**
 * Whether it is too late to sign this pair. The Hub can publish the reveal before the user signs, so the user needs a
 * full day on Target after its signature, and Target ends one day after Source (`late_open_loses` in
 * proofs/lean/CrossJ.lean).
 */
export const isCrossJOpeningLate = (route: CrossJurisdictionSwapRoute, now: number): boolean =>
  route.sourcePull !== undefined && Math.floor(now / 1_000) > route.sourcePull.deadline;

/** How often a route that something still names is looked at again after its end. */
export const CROSS_J_ROUTE_RECHECK_MS = DAY_MS;

/** From this moment, in milliseconds, no chain accepts a claim for the order. */
export const crossJRouteEnd = (route: Pick<CrossJurisdictionSwapRoute, 'createdAt'>): number =>
  (crossJDeadlines(route).target + 1) * 1_000;

/**
 * Why an Entity that does not know this order never starts to keep it, or null. The two bounds together keep every
 * order for about five days at most.
 */
export const crossJNewRouteError = (route: CrossJurisdictionSwapRoute, now: number): string | null => {
  if (now >= crossJRouteEnd(route)) return 'the order is over';
  return route.createdAt > now + DAY_MS ? 'the order was created in the future' : null;
};

/** Why no order created at that time can open at `now`, or null. */
export const crossJOpeningTimeError = (route: CrossJurisdictionSwapRoute, now: number): string | null =>
  isCrossJSourceClaimDue(route, now) ? 'too late to open its Pulls' : crossJNewRouteError(route, now);

export const assertCrossJDeadlines = (route: CrossJurisdictionSwapRoute): void => {
  const deadlines = crossJDeadlines(route);
  if (!route.sourcePull && !route.targetPull) return;
  if (route.sourcePull?.deadline !== deadlines.source || route.targetPull?.deadline !== deadlines.target) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_ORDER', 'CROSS_J_DEADLINE_ORDER');
  }
};
