import { toEntityId } from '../../protocol/identity';
import { crossJOpeningEnd, isCrossJOpeningLate } from './deadlines';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';

import { ethers } from 'ethers';
import { isLeftEntity } from '../../entity/id';
import type { CrossJurisdictionPullBinding, CrossJurisdictionPullLeg, CrossJurisdictionRevealWitness, CrossJurisdictionSwapLeg, CrossJurisdictionSwapRoute, CrossJurisdictionSwapStatus } from '../../types/cross-jurisdiction';
import {
  buildHashLadderProof,
  revealHashLadder,
  type HashLadderReveal,
} from '../../protocol/htlc/hash-ladder';
import { crossJurisdictionBookOwnerRef, deriveCanonicalCrossJurisdictionMarket } from './market';
import { abiSchemaFromType, encodeAbiParams } from '../../protocol/crypto/abi-encode';
import {
  requireCrossJurisdictionOpeningRefusal,
  requireCrossJurisdictionSwapStatus,
} from './status';

export {
  deriveCanonicalCrossJurisdictionMarket,
  deriveCanonicalCrossJurisdictionMarketForLegs,
} from './market';

export const CROSS_J_MAX_FILL_RATIO = 65_535;

export function cooperativeCrossJurisdictionSourceSpend(
  route: CrossJurisdictionSwapRoute,
  grossSourceAmount: bigint,
  grossTargetAmount?: bigint,
): bigint | undefined {
  if (deriveCanonicalCrossJurisdictionMarket(route).sourceIsBase || grossSourceAmount === 0n) return undefined;
  const exact = route.executionSourceAmount;
  if (exact === undefined || exact <= 0n) {
    throw haltRuntimeFailure('CROSS_J_SOURCE_EXECUTION_INVALID',
      `CROSS_J_SOURCE_EXECUTION_INVALID:${route.orderId}:exact=${String(exact)}:gross=${grossSourceAmount}`);
  }
  const cappedExact = exact > grossSourceAmount ? grossSourceAmount : exact;
  if (grossTargetAmount !== undefined) {
    const executedTarget = route.executionTargetAmount;
    if (executedTarget !== undefined && executedTarget > 0n && grossTargetAmount > executedTarget) {
      const fairFloor = (exact * grossTargetAmount + executedTarget - 1n) / executedTarget;
      return fairFloor >= grossSourceAmount ? grossSourceAmount : fairFloor;
    }
  }
  return cappedExact;
}

export function isCrossJurisdictionTerminalStatus(status: CrossJurisdictionSwapStatus | undefined): boolean {
  return status === 'settled' || status === 'cancelled';
}

const CROSS_J_ALLOWED_TRANSITIONS: Record<CrossJurisdictionSwapStatus, ReadonlySet<CrossJurisdictionSwapStatus>> = {
  intent: new Set(['intent', 'target_prepared', 'resting', 'cancelled']),
  target_prepared: new Set(['target_prepared', 'resting', 'clearing', 'cancelled']),
  resting: new Set(['resting', 'partially_filled', 'clear_requested', 'clearing', 'cancelled']),
  partially_filled: new Set(['partially_filled', 'clear_requested', 'clearing', 'cancelled']),
  clear_requested: new Set(['clear_requested', 'clearing', 'cancelled']),
  clearing: new Set(['clearing', 'settled', 'cancelled']),
  settled: new Set(['settled']),
  cancelled: new Set(['cancelled']),
};

export function isCrossJurisdictionRouteTransitionAllowed(
  current: CrossJurisdictionSwapStatus | undefined,
  next: CrossJurisdictionSwapStatus | undefined,
): boolean {
  if (!current || !next) return true;
  return Boolean(CROSS_J_ALLOWED_TRANSITIONS[current]?.has(next));
}

export function transitionCrossJurisdictionRouteStatus(
  route: CrossJurisdictionSwapRoute,
  nextStatus: CrossJurisdictionSwapStatus,
  updatedAt: number,
): CrossJurisdictionSwapRoute {
  if (!isCrossJurisdictionRouteTransitionAllowed(route.status, nextStatus)) {
    throw haltRuntimeFailure("CROSS_J_ROUTE_TRANSITION_INVALID", `CROSS_J_ROUTE_TRANSITION_INVALID: route=${route.orderId} ${route.status || 'intent'}->${nextStatus}`);
  }
  route.status = nextStatus;
  route.updatedAt = updatedAt;
  return route;
}

export type CrossJurisdictionFillProgressInput = {
  fillSeq: number;
  cumulativeExecutionSourceAmount: bigint;
  cumulativeExecutionTargetAmount: bigint;
};

const isFillRatio = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= CROSS_J_MAX_FILL_RATIO;

export function getCrossJurisdictionCommittedProofRatio(
  route: Pick<CrossJurisdictionSwapRoute, 'orderId' | 'cumulativeFillRatio'>,
): number {
  const ratio = route.cumulativeFillRatio ?? 0;
  if (!isFillRatio(ratio)) {
    throw haltRuntimeFailure('CROSS_J_FILL_RATIO_INVALID', `CROSS_J_FILL_RATIO_INVALID:${route.orderId}:${String(ratio)}`);
  }
  return ratio;
}

export const projectCrossJurisdictionFill = (total: bigint, ratio: number): bigint =>
  (total * BigInt(ratio)) / BigInt(CROSS_J_MAX_FILL_RATIO);

/** The one place where a fill ratio becomes money. ClauseEvaluator.applyPull rounds the same way. */
export function getCrossJurisdictionCommittedFillAmounts(route: CrossJurisdictionSwapRoute): {
  sourceTotal: bigint;
  targetTotal: bigint;
  filledSourceAmount: bigint;
  filledTargetAmount: bigint;
  fillRatio: number;
} {
  const sourceTotal = BigInt(route.source.amount);
  const targetTotal = BigInt(route.target.amount);
  const fillRatio = getCrossJurisdictionCommittedProofRatio(route);
  return {
    sourceTotal,
    targetTotal,
    filledSourceAmount: projectCrossJurisdictionFill(sourceTotal, fillRatio),
    filledTargetAmount: projectCrossJurisdictionFill(targetTotal, fillRatio),
    fillRatio,
  };
}

/** What the book really traded for this order. A closed order keeps only its claim. */
export function getCrossJurisdictionExecutedAmounts(route: CrossJurisdictionSwapRoute): { source: bigint; target: bigint } {
  const claimed = getCrossJurisdictionCommittedFillAmounts(route);
  return {
    source: route.executionSourceAmount ?? claimed.filledSourceAmount,
    target: route.executionTargetAmount ?? claimed.filledTargetAmount,
  };
}

/**
 * The one rule that turns traded amounts into the fill ratio: floor to the largest uint16 step
 * whose target claim never exceeds traded target, preventing rounding surplus drain against a Hub.
 * It moves only when both claims grow, so a trade below one step leaves it unchanged.
 */
export function crossJurisdictionFillRatioAfter(route: CrossJurisdictionSwapRoute, executedTarget: bigint): number {
  const previous = getCrossJurisdictionCommittedFillAmounts(route);
  const ratio = previous.targetTotal <= 0n || executedTarget <= 0n
    ? 0
    : executedTarget >= previous.targetTotal
      ? CROSS_J_MAX_FILL_RATIO
      : Number((executedTarget * BigInt(CROSS_J_MAX_FILL_RATIO)) / previous.targetTotal);
  return ratio > previous.fillRatio
    && projectCrossJurisdictionFill(previous.sourceTotal, ratio) > previous.filledSourceAmount
    && projectCrossJurisdictionFill(previous.targetTotal, ratio) > previous.filledTargetAmount
    ? ratio
    : previous.fillRatio;
}

/**
 * Each step carries both traded totals, so a later one replaces every earlier one that never arrived.
 * Undefined when the step adds nothing to both totals, trades above the order or above its limit price.
 */
export function applyCrossJurisdictionFillProgress(
  route: CrossJurisdictionSwapRoute,
  input: CrossJurisdictionFillProgressInput,
  updatedAt: number,
): CrossJurisdictionSwapRoute | undefined {
  const { fillSeq, cumulativeExecutionSourceAmount: source, cumulativeExecutionTargetAmount: target } = input;
  const executed = getCrossJurisdictionExecutedAmounts(route);
  if (
    fillSeq <= (route.fillSeq ?? 0) || source <= executed.source || target <= executed.target
    || source > BigInt(route.source.amount) || target > BigInt(route.target.amount)
  ) return undefined;
  const cumulativeFillRatio = crossJurisdictionFillRatioAfter(route, target);
  // Compare against exact order totals (no rounding) so floored uint16 steps never reject limit-price fills.
  if (
    !deriveCanonicalCrossJurisdictionMarket(route).sourceIsBase
    && source * BigInt(route.target.amount) > target * BigInt(route.source.amount)
  ) return undefined;
  return {
    ...route,
    fillSeq,
    cumulativeFillRatio,
    executionSourceAmount: source,
    executionTargetAmount: target,
    status: cumulativeFillRatio >= CROSS_J_MAX_FILL_RATIO ? 'clear_requested' : 'partially_filled',
    updatedAt,
  };
}

const normalizeJurisdiction = (value: string): string => String(value || '').trim().toLowerCase();
const ROUTE_HASH_ABI_TYPES = [
  'string',
  'string', 'string', 'string', 'string',
  'string', 'string', 'string', 'uint256', 'uint256',
  'string', 'string', 'string', 'uint256', 'uint256',
  'uint256',
] as const;

function requireRuntimeSeed(runtimeSeed: string | undefined): string {
  const seed = String(runtimeSeed || '').trim();
  if (!seed) {
    throw new Error('CRYPTO_DETERMINISM_VIOLATION: cross-jurisdiction hashladder requires env.runtimeSeed');
  }
  return seed;
}

export function deriveCrossJurisdictionPrivateSeed(
  runtimeSeed: string | undefined,
  route: CrossJurisdictionSwapRoute,
): string {
  const seed = requireRuntimeSeed(runtimeSeed);
  const routeHash = route.routeHash || deriveCrossJurisdictionRouteHash(route);
  return ethers.keccak256(ethers.toUtf8Bytes([
    'xln:cross-j:hashladder-private-seed:v1',
    seed,
    routeHash,
  ].join(':')));
}

const optionalString = (value: unknown): string | undefined => {
  const text = String(value ?? '').trim();
  return text ? text : undefined;
};

const optionalNumber = (value: unknown): number | undefined =>
  value === undefined || value === null ? undefined : Number(value);

const optionalBigInt = (value: unknown): bigint | undefined =>
  value === undefined || value === null ? undefined : BigInt(value as bigint | number | string);

const cloneCrossJurisdictionSwapLeg = (value: CrossJurisdictionSwapLeg): CrossJurisdictionSwapLeg => ({
  jurisdiction: String(value.jurisdiction || ''),
  entityId: String(value.entityId || ''),
  counterpartyEntityId: String(value.counterpartyEntityId || ''),
  tokenId: Number(value.tokenId),
  amount: BigInt(value.amount),
});

const cloneCrossJurisdictionRevealWitness = (witness: CrossJurisdictionRevealWitness): CrossJurisdictionRevealWitness => ({
  fillRatio: witness.fillRatio,
  fullSecret: witness.fullSecret,
  reveals: [...witness.reveals],
});

const cloneCrossJurisdictionPullLeg = (value: CrossJurisdictionPullLeg | undefined): CrossJurisdictionPullLeg | undefined => {
  if (!value) return undefined;
  return {
    pullId: String(value.pullId || ''),
    tokenId: Number(value.tokenId),
    amount: BigInt(value.amount),
    signedAmount: BigInt(value.signedAmount),
    fullHash: String(value.fullHash || ''),
    partialRoot: String(value.partialRoot || ''),
  };
};

export function cloneCrossJurisdictionRoute(route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute {
  const clone: CrossJurisdictionSwapRoute = {
    orderId: String(route.orderId || ''),
    source: cloneCrossJurisdictionSwapLeg(route.source),
    target: cloneCrossJurisdictionSwapLeg(route.target),
    status: requireCrossJurisdictionSwapStatus(route.status),
    createdAt: Number(route.createdAt || 0),
    updatedAt: Number(route.updatedAt || 0),
  };
  const routeHash = optionalString(route.routeHash);
  const sourceSignerId = optionalString(route.sourceSignerId);
  const sourceHubSignerId = optionalString(route.sourceHubSignerId);
  const targetHubSignerId = optionalString(route.targetHubSignerId);
  const targetSignerId = optionalString(route.targetSignerId);
  const sourcePull = cloneCrossJurisdictionPullLeg(route.sourcePull);
  const targetPull = cloneCrossJurisdictionPullLeg(route.targetPull);
  const fillSeq = optionalNumber(route.fillSeq);
  const cumulativeFillRatio = optionalNumber(route.cumulativeFillRatio);
  const executionSourceAmount = optionalBigInt(route.executionSourceAmount);
  const executionTargetAmount = optionalBigInt(route.executionTargetAmount);
  const sourceRegistryFillRatio = optionalNumber(route.sourceRegistryFillRatio);
  const targetRegistryFillRatio = optionalNumber(route.targetRegistryFillRatio);

  if (routeHash) clone.routeHash = routeHash;
  if (sourceSignerId) clone.sourceSignerId = sourceSignerId;
  if (sourceHubSignerId) clone.sourceHubSignerId = sourceHubSignerId;
  if (targetHubSignerId) clone.targetHubSignerId = targetHubSignerId;
  if (targetSignerId) clone.targetSignerId = targetSignerId;
  if (sourcePull) clone.sourcePull = sourcePull;
  if (targetPull) clone.targetPull = targetPull;
  if (fillSeq !== undefined) clone.fillSeq = fillSeq;
  if (cumulativeFillRatio !== undefined) clone.cumulativeFillRatio = cumulativeFillRatio;
  if (executionSourceAmount !== undefined) clone.executionSourceAmount = executionSourceAmount;
  if (executionTargetAmount !== undefined) clone.executionTargetAmount = executionTargetAmount;
  if (sourceRegistryFillRatio !== undefined) clone.sourceRegistryFillRatio = sourceRegistryFillRatio;
  if (targetRegistryFillRatio !== undefined) clone.targetRegistryFillRatio = targetRegistryFillRatio;
  if (route.sourceReveal) clone.sourceReveal = cloneCrossJurisdictionRevealWitness(route.sourceReveal);
  if (route.openingRefusal !== undefined) clone.openingRefusal = requireCrossJurisdictionOpeningRefusal(route.openingRefusal);
  return clone;
}

/** The Pull of one leg, on its own chain. */
export const crossJurisdictionLegPull = (
  route: CrossJurisdictionSwapRoute,
  leg: CrossJurisdictionPullBinding['leg'],
): CrossJurisdictionPullLeg | undefined => leg === 'source' ? route.sourcePull : route.targetPull;

/** The same three values name the order in the Pull and in its close. */
export function buildCrossJurisdictionPullBinding(
  route: CrossJurisdictionSwapRoute,
  leg: CrossJurisdictionPullBinding['leg'],
): CrossJurisdictionPullBinding {
  const { orderId, routeHash } = withCanonicalCrossJurisdictionRouteHash(route);
  if (!routeHash) throw haltRuntimeFailure('CROSS_J_ROUTE_HASH_MISSING', `CROSS_J_ROUTE_HASH_MISSING:${orderId}`);
  return { orderId, routeHash, leg };
}

const ROUTE_HASH_SCHEMAS = ROUTE_HASH_ABI_TYPES.map(abiSchemaFromType);

/** What the order is: the terms its user signs. Everything else about it follows from them or is progress. */
export function deriveCrossJurisdictionRouteHash(route: CrossJurisdictionSwapRoute): string {
  if (!Number.isSafeInteger(route.createdAt) || route.createdAt <= 0 || !Number.isSafeInteger(crossJOpeningEnd(route))) {
    throw haltRuntimeFailure('CROSS_J_CREATED_AT_INVALID', 'CROSS_J_CREATED_AT_INVALID');
  }
  const leg = (value: CrossJurisdictionSwapLeg) => [
    normalizeJurisdiction(value.jurisdiction),
    toEntityId(value.entityId),
    toEntityId(value.counterpartyEntityId),
    BigInt(value.tokenId),
    BigInt(value.amount),
  ];
  return ethers.keccak256(encodeAbiParams(ROUTE_HASH_SCHEMAS, [
    route.orderId,
    ...[route.sourceSignerId, route.sourceHubSignerId, route.targetHubSignerId, route.targetSignerId]
      .map(signer => String(signer ?? '').toLowerCase()),
    ...leg(route.source),
    ...leg(route.target),
    BigInt(route.createdAt),
  ]));
}

export function withCanonicalCrossJurisdictionRouteHash(route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute {
  // An order between two Accounts of one chain has no book.
  crossJurisdictionBookOwnerRef(route);
  const routeHash = deriveCrossJurisdictionRouteHash(route);
  if (route.routeHash && route.routeHash.toLowerCase() !== routeHash.toLowerCase()) {
    throw haltRuntimeFailure("CROSS_J_ROUTE_HASH_MISMATCH", `CROSS_J_ROUTE_HASH_MISMATCH:${route.orderId}`);
  }
  return { ...route, routeHash };
}

export function deriveCrossJurisdictionPullId(route: CrossJurisdictionSwapRoute, leg: 'source' | 'target'): string {
  const routeHash = route.routeHash || deriveCrossJurisdictionRouteHash(route);
  return ethers.keccak256(ethers.toUtf8Bytes([
    'xln:cross-j:pull-id:v1',
    routeHash,
    leg,
  ].join(':')));
}

function deriveCrossJurisdictionHashLadderProof(
  route: CrossJurisdictionSwapRoute,
  privateSeed: string,
) {
  const seed = String(privateSeed || '').trim();
  if (!seed) throw haltRuntimeFailure("CROSS_J_HASHLADDER_PRIVATE_SEED_MISSING", `CROSS_J_HASHLADDER_PRIVATE_SEED_MISSING:${route.orderId}`);
  return buildHashLadderProof(seed);
}

export function signedCrossJurisdictionAmountForBeneficiary(
  beneficiaryEntityId: string,
  counterpartyEntityId: string,
  amount: bigint,
): bigint {
  return isLeftEntity(toEntityId(beneficiaryEntityId), toEntityId(counterpartyEntityId))
    ? amount
    : -amount;
}

export function buildPreparedCrossJurisdictionRoute(
  route: CrossJurisdictionSwapRoute,
  options: {
    runtimeSeed?: string | undefined;
    now: number;
  },
): CrossJurisdictionSwapRoute {
  const now = Math.floor(Number(options.now || 0));
  if (!Number.isFinite(now) || now <= 0) throw haltRuntimeFailure("CROSS_J_NOW_INVALID", `CROSS_J_NOW_INVALID:${options.now}`);
  const canonicalRoute = withCanonicalCrossJurisdictionRouteHash(route);
  if (isCrossJOpeningLate(canonicalRoute, now)) {
    throw haltRuntimeFailure("CROSS_J_OPENING_TOO_LATE", `CROSS_J_OPENING_TOO_LATE:${route.orderId}`);
  }
  const privateSeed = deriveCrossJurisdictionPrivateSeed(options.runtimeSeed, canonicalRoute);
  const proof = deriveCrossJurisdictionHashLadderProof(canonicalRoute, privateSeed);
  const sourceAmount = BigInt(canonicalRoute.source.amount);
  const targetAmount = BigInt(canonicalRoute.target.amount);
  const sourcePullId = deriveCrossJurisdictionPullId(canonicalRoute, 'source');
  const targetPullId = deriveCrossJurisdictionPullId(canonicalRoute, 'target');
  return {
    ...canonicalRoute,
    sourcePull: {
      pullId: sourcePullId,
      tokenId: Number(route.source.tokenId),
      amount: sourceAmount,
      signedAmount: signedCrossJurisdictionAmountForBeneficiary(
        route.source.counterpartyEntityId,
        route.source.entityId,
        sourceAmount,
      ),
      fullHash: proof.fullHash,
      partialRoot: proof.partialRoot,
    },
    targetPull: {
      pullId: targetPullId,
      tokenId: Number(route.target.tokenId),
      amount: targetAmount,
      signedAmount: signedCrossJurisdictionAmountForBeneficiary(
        route.target.counterpartyEntityId,
        route.target.entityId,
        targetAmount,
      ),
      fullHash: proof.fullHash,
      partialRoot: proof.partialRoot,
    },
    status: 'target_prepared',
    updatedAt: now,
  };
}

export function buildCrossJurisdictionPullReveal(
  route: CrossJurisdictionSwapRoute,
  fillRatio: number,
  privateSeed: string,
): HashLadderReveal {
  const proof = deriveCrossJurisdictionHashLadderProof(route, privateSeed);
  return revealHashLadder(proof, fillRatio);
}
