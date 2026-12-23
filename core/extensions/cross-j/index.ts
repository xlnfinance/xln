import { toEntityId } from '../../protocol/identity';
import { assertCrossJDeadlines, crossJDeadlines, isCrossJSourceClaimDue } from './deadlines';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';

import { ethers } from 'ethers';
import { isLeftEntity } from '../../entity/id';
import type { CrossJurisdictionBookAdmission, CrossJurisdictionCloseProof, CrossJurisdictionPullBinding, CrossJurisdictionPullLeg, CrossJurisdictionRevealWitness, CrossJurisdictionSwapLeg, CrossJurisdictionSwapRoute, CrossJurisdictionSwapStatus } from '../../types/cross-jurisdiction';
import type { RuntimeReplica } from '../../runtime/types';
import {
  buildHashLadderProof,
  revealHashLadder,
  type HashLadderReveal,
} from '../../protocol/htlc/hash-ladder';
import { crossJurisdictionBookOwnerRef, deriveCanonicalCrossJurisdictionMarket } from './market';
import { deriveCanonicalSwapFillRatio } from '../../books/swap/swap-execution';
import { abiSchemaFromType, encodeAbiParams } from '../../protocol/crypto/abi-encode';
import {
  requireCrossJurisdictionBookStatus,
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
): bigint | undefined {
  if (deriveCanonicalCrossJurisdictionMarket(route).sourceIsBase || grossSourceAmount === 0n) return undefined;
  const exact = route.executionSourceAmount;
  if (exact === undefined || exact <= 0n || exact > grossSourceAmount) {
    throw haltRuntimeFailure('CROSS_J_SOURCE_EXECUTION_INVALID',
      `CROSS_J_SOURCE_EXECUTION_INVALID:${route.orderId}:exact=${String(exact)}:gross=${grossSourceAmount}`);
  }
  return exact;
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

const projectFill = (total: bigint, ratio: number): bigint =>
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
    filledSourceAmount: projectFill(sourceTotal, fillRatio),
    filledTargetAmount: projectFill(targetTotal, fillRatio),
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
 * The one rule that turns traded amounts into the fill ratio: the first ratio whose target claim
 * covers the traded target. It moves only when both claims grow, so a trade below one step leaves it.
 */
export function crossJurisdictionFillRatioAfter(route: CrossJurisdictionSwapRoute, executedTarget: bigint): number {
  const previous = getCrossJurisdictionCommittedFillAmounts(route);
  const ratio = deriveCanonicalSwapFillRatio(previous.targetTotal, executedTarget);
  return projectFill(previous.sourceTotal, ratio) > previous.filledSourceAmount
    && projectFill(previous.targetTotal, ratio) > previous.filledTargetAmount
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
  // A trade at the limit price or better never spends more quote than its ratio claims, and the close
  // pays exactly that spend.
  if (
    !deriveCanonicalCrossJurisdictionMarket(route).sourceIsBase
    && source > projectFill(BigInt(route.source.amount), cumulativeFillRatio)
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
    deadline: Number(value.deadline),
    fullHash: String(value.fullHash || ''),
    partialRoot: String(value.partialRoot || ''),
  };
};

export function hashCrossJurisdictionCloseBinary(binary: string): string {
  return ethers.keccak256(String(binary || '0x') as `0x${string}`);
}

export function cloneCrossJurisdictionCloseProof(
  proof: CrossJurisdictionCloseProof,
): CrossJurisdictionCloseProof {
  const fillRatio = Number(proof.fillRatio);
  if (!Number.isSafeInteger(fillRatio) || fillRatio < 0 || fillRatio > CROSS_J_MAX_FILL_RATIO) {
    throw haltRuntimeFailure("CROSS_J_CLOSE_PROOF_FILL_RATIO_INVALID", `CROSS_J_CLOSE_PROOF_FILL_RATIO_INVALID:${String(proof.fillRatio)}`);
  }
  if (
    proof.closeMode !== 'full'
    && proof.closeMode !== 'partial_cancel_remainder'
    && proof.closeMode !== 'pure_cancel'
  ) {
    throw haltRuntimeFailure("CROSS_J_CLOSE_PROOF_MODE_INVALID", `CROSS_J_CLOSE_PROOF_MODE_INVALID:${String(proof.closeMode)}`);
  }
  return {
    orderId: String(proof.orderId || ''),
    routeHash: String(proof.routeHash || ''),
    sourcePullId: String(proof.sourcePullId || ''),
    targetPullId: String(proof.targetPullId || ''),
    // Clone exact signed financial evidence. Clamping/flooring here would make
    // the in-memory proof differ from the value authenticated at the boundary.
    fillRatio,
    cumulativeSourceAmount: BigInt(proof.cumulativeSourceAmount ?? 0n),
    cumulativeTargetAmount: BigInt(proof.cumulativeTargetAmount ?? 0n),
    binaryHash: String(proof.binaryHash || ''),
    closeMode: proof.closeMode,
  };
}

export function withCrossJurisdictionCloseProofProgress(
  route: CrossJurisdictionSwapRoute,
  proof: CrossJurisdictionCloseProof,
  updatedAt: number,
): CrossJurisdictionSwapRoute {
  return { ...route, cumulativeFillRatio: proof.fillRatio, updatedAt };
}

export function buildCrossJurisdictionCloseProof(
  route: CrossJurisdictionSwapRoute,
  binary: string,
): CrossJurisdictionCloseProof {
  const canonical = withCanonicalCrossJurisdictionRouteHash(route);
  if (!canonical.sourcePull || !canonical.targetPull) {
    throw haltRuntimeFailure("CROSS_J_CLOSE_PROOF_PULLS_MISSING", `CROSS_J_CLOSE_PROOF_PULLS_MISSING:${canonical.orderId}`);
  }
  const {
    filledSourceAmount: cumulativeSourceAmount,
    filledTargetAmount: cumulativeTargetAmount,
    fillRatio,
  } = getCrossJurisdictionCommittedFillAmounts(canonical);
  return cloneCrossJurisdictionCloseProof({
    orderId: canonical.orderId,
    routeHash: canonical.routeHash || deriveCrossJurisdictionRouteHash(canonical),
    sourcePullId: canonical.sourcePull.pullId,
    targetPullId: canonical.targetPull.pullId,
    fillRatio,
    cumulativeSourceAmount,
    cumulativeTargetAmount,
    binaryHash: hashCrossJurisdictionCloseBinary(binary),
    closeMode: fillRatio >= CROSS_J_MAX_FILL_RATIO
      ? 'full'
      : fillRatio <= 0
        ? 'pure_cancel'
        : 'partial_cancel_remainder',
  });
}

export function getCrossJurisdictionPrivateSeed(
  env: Pick<RuntimeReplica, 'runtimeSeed'>,
  route: CrossJurisdictionSwapRoute,
): string {
  return deriveCrossJurisdictionPrivateSeed(env.runtimeSeed, route);
}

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
  const sourceCloseProof = route.sourceCloseProof
    ? cloneCrossJurisdictionCloseProof(route.sourceCloseProof)
    : undefined;
  const targetCloseProof = route.targetCloseProof
    ? cloneCrossJurisdictionCloseProof(route.targetCloseProof)
    : undefined;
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
  if (sourceCloseProof) clone.sourceCloseProof = sourceCloseProof;
  if (targetCloseProof) clone.targetCloseProof = targetCloseProof;
  if (fillSeq !== undefined) clone.fillSeq = fillSeq;
  if (cumulativeFillRatio !== undefined) clone.cumulativeFillRatio = cumulativeFillRatio;
  if (executionSourceAmount !== undefined) clone.executionSourceAmount = executionSourceAmount;
  if (executionTargetAmount !== undefined) clone.executionTargetAmount = executionTargetAmount;
  if (sourceRegistryFillRatio !== undefined) clone.sourceRegistryFillRatio = sourceRegistryFillRatio;
  if (targetRegistryFillRatio !== undefined) clone.targetRegistryFillRatio = targetRegistryFillRatio;
  if (route.sourceReveal) clone.sourceReveal = cloneCrossJurisdictionRevealWitness(route.sourceReveal);
  return clone;
}

export function cloneCrossJurisdictionPullBinding(
  binding: CrossJurisdictionPullBinding,
): CrossJurisdictionPullBinding {
  const clone: CrossJurisdictionPullBinding = {
    orderId: String(binding.orderId || ''),
    routeHash: String(binding.routeHash || ''),
    leg: binding.leg,
  };
  if (binding.status !== undefined) clone.status = requireCrossJurisdictionSwapStatus(binding.status);
  return clone;
}

export function buildCrossJurisdictionPullBinding(
  route: CrossJurisdictionSwapRoute,
  leg: CrossJurisdictionPullBinding['leg'],
): CrossJurisdictionPullBinding {
  const canonical = withCanonicalCrossJurisdictionRouteHash(route);
  return cloneCrossJurisdictionPullBinding({
    orderId: canonical.orderId,
    routeHash: canonical.routeHash || deriveCrossJurisdictionRouteHash(canonical),
    leg,
    status: canonical.status,
  });
}

export function cloneCrossJurisdictionBookAdmission(
  admission: CrossJurisdictionBookAdmission,
): CrossJurisdictionBookAdmission {
  return {
    orderId: String(admission.orderId || ''),
    routeHash: String(admission.routeHash || ''),
    sourceEntityId: String(admission.sourceEntityId || ''),
    bookOwnerEntityId: String(admission.bookOwnerEntityId || ''),
    status: requireCrossJurisdictionBookStatus(admission.status),
    route: cloneCrossJurisdictionRoute(admission.route),
    updatedAt: Number(admission.updatedAt || 0),
  };
}

const ROUTE_HASH_SCHEMAS = ROUTE_HASH_ABI_TYPES.map(abiSchemaFromType);

/** What the order is: the terms its user signs. Everything else about it follows from them or is progress. */
export function deriveCrossJurisdictionRouteHash(route: CrossJurisdictionSwapRoute): string {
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
  assertCrossJDeadlines(route);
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

const assertCrossJurisdictionAssetRouteIsUseful = (route: CrossJurisdictionSwapRoute): void => {
  const sameJurisdiction = normalizeJurisdiction(route.source.jurisdiction) === normalizeJurisdiction(route.target.jurisdiction);
  const sameToken = Number(route.source.tokenId) === Number(route.target.tokenId);
  if (sameJurisdiction && sameToken) {
    throw haltRuntimeFailure("CROSS_J_SAME_JURISDICTION_TOKEN_INVALID", `CROSS_J_SAME_JURISDICTION_TOKEN_INVALID:${route.orderId}:` +
        `${route.source.jurisdiction}:${route.source.tokenId}`);
  }
};

export function buildPreparedCrossJurisdictionRoute(
  route: CrossJurisdictionSwapRoute,
  options: {
    runtimeSeed?: string | undefined;
    now: number;
  },
): CrossJurisdictionSwapRoute {
  const now = Math.floor(Number(options.now || 0));
  if (!Number.isFinite(now) || now <= 0) throw haltRuntimeFailure("CROSS_J_NOW_INVALID", `CROSS_J_NOW_INVALID:${options.now}`);
  // Both Pull deadlines follow from the signed creation time. No hub-selected clock can replace them.
  const canonicalRoute = withCanonicalCrossJurisdictionRouteHash(route);
  if (isCrossJSourceClaimDue(canonicalRoute, now)) {
    throw haltRuntimeFailure("CROSS_J_OPENING_TOO_LATE", `CROSS_J_OPENING_TOO_LATE:${route.orderId}`);
  }
  assertCrossJurisdictionAssetRouteIsUseful(canonicalRoute);
  const privateSeed = deriveCrossJurisdictionPrivateSeed(options.runtimeSeed, canonicalRoute);
  const proof = deriveCrossJurisdictionHashLadderProof(canonicalRoute, privateSeed);
  const sourceAmount = BigInt(canonicalRoute.source.amount);
  const targetAmount = BigInt(canonicalRoute.target.amount);
  const deadlines = crossJDeadlines(canonicalRoute);
  const sourcePullId = deriveCrossJurisdictionPullId(canonicalRoute, 'source');
  const targetPullId = deriveCrossJurisdictionPullId(canonicalRoute, 'target');
  return {
    ...canonicalRoute,
    sourcePull: {
      pullId: sourcePullId,
      deadline: deadlines.source,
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
      deadline: deadlines.target,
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
