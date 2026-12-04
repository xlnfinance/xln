import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS, type UnixMs } from '../../protocol/units';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

// Protocol constant (seconds), pinned identically in Rust `cross_j_route.rs`:
// 144s finality (12 * 12s) + 5s observation + 24s Target inclusion (2 * 12s) +
// 60s relative clock skew (2 * 30s) = 233s. Must NEVER be computed from mutable
// operator config, otherwise changing poll/confirmation settings splits consensus
// or halts WAL replay on in-flight routes.
export const CROSS_J_LEG_MARGIN = 233;

/** Domain math consumes validated milliseconds and emits only settlement seconds. */
export const crossJDeadlines = (expiry: UnixMs): { source: UnixS; target: UnixS } => {
  const source = unixMsToUnixSFloor(expiry);
  return { source, target: toUnixS(source + CROSS_J_LEG_MARGIN) };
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
