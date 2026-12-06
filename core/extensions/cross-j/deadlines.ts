import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS, type UnixMs } from '../../protocol/units';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

// Protocol constant (seconds), pinned identically across consensus replay:
// 1 hour (3600s) safety margin covering L1 congestion, finality, observation,
// target inclusion, relative clock skew, and offline user signing. Must NEVER
// be computed from mutable operator config, otherwise changing poll/confirmation
// settings splits consensus or halts WAL replay on in-flight routes.
export const CROSS_J_LEG_MARGIN = 3600;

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
