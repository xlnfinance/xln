import { toUnixMs, toUnixS, unixMsToUnixSFloor, type UnixS, type UnixMs } from '../../protocol/units';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

// Protocol constant (seconds), pinned identically across consensus replay:
// 1 hour (3600s) safety margin covering L1 congestion, finality, observation,
// target inclusion, relative clock skew, and offline user signing. Must NEVER
// be computed from mutable operator config, otherwise changing poll/confirmation
// settings splits consensus or halts WAL replay on in-flight routes.
export const CROSS_J_LEG_MARGIN = 3600;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertValidExpiryMs = (expiry: unknown): number => {
  if (typeof expiry !== 'number' || !Number.isSafeInteger(expiry) || expiry < 1000) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_MISSING', 'CROSS_J_DEADLINE_MISSING');
  }
  return expiry;
};

/** Domain math consumes validated milliseconds and emits only settlement seconds. */
export const crossJDeadlines = (expiry: UnixMs): { source: UnixS; target: UnixS } => {
  const validatedExpiry = assertValidExpiryMs(expiry);
  const source = unixMsToUnixSFloor(toUnixMs(validatedExpiry));
  const targetRaw = source + CROSS_J_LEG_MARGIN;
  if (!Number.isSafeInteger(targetRaw)) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_ORDER', 'CROSS_J_DEADLINE_ORDER');
  }
  return { source, target: toUnixS(targetRaw) };
};

export const parseCrossJDeadlines = (route: Pick<CrossJurisdictionSwapRoute, 'expiresAt'>): { source: UnixS; target: UnixS } => {
  if (!isRecord(route) || !Object.hasOwn(route, 'expiresAt')) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_MISSING', 'CROSS_J_DEADLINE_MISSING');
  }
  const expiry = assertValidExpiryMs(route.expiresAt);
  return crossJDeadlines(toUnixMs(expiry));
};

export const assertCrossJDeadlines = (route: CrossJurisdictionSwapRoute): void => {
  const deadlines = parseCrossJDeadlines(route);
  const hasSourcePull = Object.hasOwn(route, 'sourcePull') && route.sourcePull !== undefined;
  const hasTargetPull = Object.hasOwn(route, 'targetPull') && route.targetPull !== undefined;
  if (!hasSourcePull && !hasTargetPull) return;
  if (!isRecord(route.sourcePull) || !isRecord(route.targetPull)) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_ORDER', 'CROSS_J_DEADLINE_ORDER');
  }
  if (!Object.hasOwn(route.sourcePull, 'deadline') || !Object.hasOwn(route.targetPull, 'deadline')) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_ORDER', 'CROSS_J_DEADLINE_ORDER');
  }
  const source = route.sourcePull.deadline;
  const target = route.targetPull.deadline;
  if (
    typeof source !== 'number'
    || typeof target !== 'number'
    || !Number.isSafeInteger(source)
    || !Number.isSafeInteger(target)
    || source !== deadlines.source
    || target !== deadlines.target
    || source + CROSS_J_LEG_MARGIN > target
  ) {
    throw haltRuntimeFailure('CROSS_J_DEADLINE_ORDER', 'CROSS_J_DEADLINE_ORDER');
  }
};
