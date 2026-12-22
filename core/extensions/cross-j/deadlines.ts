import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS, type UnixMs } from '../../protocol/units';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

// Protocol constant (seconds), pinned identically across consensus replay:
// 1 hour (3600s) safety margin covering L1 congestion, finality, observation,
// target inclusion, relative clock skew, and offline user signing. Must NEVER
// be computed from mutable operator config, otherwise changing poll/confirmation
// settings splits consensus or halts WAL replay on in-flight routes.
export const CROSS_J_LEG_MARGIN = 3600;

/**
 * An order trades until its expiry. The margin after it is for the paired close and, if the user stays silent,
 * for the reveal on the source chain; the next one is for the port to the target chain.
 */
export const crossJDeadlines = (expiry: UnixMs): { source: UnixS; target: UnixS } => {
  const source = toUnixS(unixMsToUnixSFloor(expiry) + CROSS_J_LEG_MARGIN);
  return { source, target: toUnixS(source + CROSS_J_LEG_MARGIN) };
};

/**
 * When a filled order goes to the chain, in milliseconds: half of the margin for the paired close, half for a
 * batch that may have to wait behind another one. From here on the Hub reveals nothing to the user off chain:
 * a user that keeps the Target half and ignores the Source half would be paid for free.
 */
export const crossJSourceClaimAt = (sourceDeadline: number): number => (sourceDeadline - CROSS_J_LEG_MARGIN / 2) * 1_000;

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
