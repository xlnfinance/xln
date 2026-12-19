import { toEntityId } from '../../protocol/identity';
import { assertCrossJDeadlines, parseCrossJDeadlines } from './deadlines';
import { rejectFailure, haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';

import { ethers } from 'ethers';
import { isLeftEntity } from '../../entity/id';
import type { CrossJurisdictionBookAdmission, CrossJurisdictionCloseProof, CrossJurisdictionRouteDomain, CrossJurisdictionPullBinding, CrossJurisdictionPullLeg, CrossJurisdictionSwapLeg, CrossJurisdictionSwapRoute, CrossJurisdictionSwapStatus, CrossJurisdictionTimePolicy } from '../../types/cross-jurisdiction';
import type { RuntimeReplica } from '../../runtime/types';
import {
  buildHashLadderProof,
  revealHashLadder,
  type HashLadderReveal,
} from '../../protocol/htlc/hash-ladder';
import {
  deriveCanonicalCrossJurisdictionBookOwner,
  deriveCanonicalCrossJurisdictionMarket,
  deriveCanonicalCrossJurisdictionVenueId,
} from './market';
import { exactFillRatioToUint16 } from '../../books/swap/swap-execution';
import { abiSchemaFromType, encodeAbiParams } from '../../protocol/crypto/abi-encode';
import { canonicalAccountDisputeConfig } from '../../account/config/dispute-config';
import {
  requireCrossJurisdictionBookStatus,
  requireCrossJurisdictionSwapStatus,
} from './status';

export {
  deriveCanonicalCrossJurisdictionBookOwnerForLegs,
  deriveCanonicalCrossJurisdictionMarket,
  deriveCanonicalCrossJurisdictionMarketForLegs,
} from './market';

/** Book TTL default only — not a sealed pull/settlement reveal window. */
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

const CROSS_J_STATUS_RANK: Record<CrossJurisdictionSwapStatus, number> = {
  intent: 10,
  target_prepared: 20,
  resting: 40,
  partially_filled: 50,
  clear_requested: 60,
  clearing: 70,
  settled: 120,
  cancelled: 120,
  expired: 120,
};

export function isCrossJurisdictionTerminalStatus(status: CrossJurisdictionSwapStatus | undefined): boolean {
  return status === 'settled' || status === 'cancelled' || status === 'expired';
}

export function compareCrossJurisdictionRouteStatus(
  current: CrossJurisdictionSwapStatus | undefined,
  next: CrossJurisdictionSwapStatus | undefined,
): number {
  return (CROSS_J_STATUS_RANK[next || 'intent'] ?? 0) - (CROSS_J_STATUS_RANK[current || 'intent'] ?? 0);
}

const CROSS_J_ALLOWED_TRANSITIONS: Record<CrossJurisdictionSwapStatus, ReadonlySet<CrossJurisdictionSwapStatus>> = {
  intent: new Set(['intent', 'target_prepared', 'resting', 'cancelled', 'expired']),
  target_prepared: new Set(['target_prepared', 'resting', 'clearing', 'cancelled', 'expired']),
  resting: new Set(['resting', 'partially_filled', 'clear_requested', 'clearing', 'cancelled', 'expired']),
  partially_filled: new Set(['partially_filled', 'clear_requested', 'clearing', 'cancelled', 'expired']),
  clear_requested: new Set(['clear_requested', 'clearing', 'cancelled', 'expired']),
  clearing: new Set(['clearing', 'settled', 'cancelled', 'expired']),
  settled: new Set(['settled']),
  cancelled: new Set(['cancelled']),
  expired: new Set(['expired']),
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

export function isCrossJurisdictionRouteExpired(route: CrossJurisdictionSwapRoute, now: number): boolean {
  const expiresAt = Number(route.expiresAt || 0);
  return Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now;
}

export type CrossJurisdictionFillProgressInput = {
  fillSeq?: number | undefined;
  cumulativeFillRatio: number;
  fillNumerator?: bigint | undefined;
  fillDenominator?: bigint | undefined;
  incrementalSourceAmount?: bigint | undefined;
  incrementalTargetAmount?: bigint | undefined;
  cumulativeSourceAmount?: bigint | undefined;
  cumulativeTargetAmount?: bigint | undefined;
  cumulativeExecutionSourceAmount?: bigint | undefined;
  cumulativeExecutionTargetAmount?: bigint | undefined;
};

export type CrossJurisdictionFillProgress = {
  fillSeq: number;
  previousRatio: number;
  nextRatio: number;
  fillNumerator: bigint;
  fillDenominator: bigint;
  previousSourceAmount: bigint;
  previousTargetAmount: bigint;
  cumulativeSourceAmount: bigint;
  cumulativeTargetAmount: bigint;
  incrementalSourceAmount: bigint;
  incrementalTargetAmount: bigint;
};

const clampFillRatio = (value: unknown): number =>
  Math.max(0, Math.min(CROSS_J_MAX_FILL_RATIO, Math.floor(Number(value) || 0)));

const scaleByExactRatio = (total: bigint, numerator: bigint, denominator: bigint): bigint =>
  numerator >= denominator ? total : (total * numerator) / denominator;

type CrossJurisdictionExactFillRatioInput = {
  fillNumerator?: bigint | undefined;
  fillDenominator?: bigint | undefined;
  orderId?: string | undefined;
};

type CrossJurisdictionExactFillRatio = {
  numerator: bigint;
  denominator: bigint;
};

const readCrossJurisdictionExactFillRatio = (
  input: CrossJurisdictionExactFillRatioInput,
  defaultOrderId: string,
): CrossJurisdictionExactFillRatio | undefined => {
  const hasExactFillRatio = input.fillNumerator !== undefined || input.fillDenominator !== undefined;
  if (!hasExactFillRatio) return undefined;
  const orderId = input.orderId || defaultOrderId;
  if (input.fillNumerator === undefined || input.fillDenominator === undefined) {
    throw haltRuntimeFailure("CROSS_J_EXACT_FILL_RATIO_INCOMPLETE", `CROSS_J_EXACT_FILL_RATIO_INCOMPLETE:${orderId}`);
  }
  if (input.fillDenominator <= 0n || input.fillNumerator < 0n || input.fillNumerator > input.fillDenominator) {
    throw haltRuntimeFailure("CROSS_J_EXACT_FILL_RATIO_INVALID", `CROSS_J_EXACT_FILL_RATIO_INVALID:${orderId}:${input.fillNumerator}/${input.fillDenominator}`);
  }
  return {
    numerator: input.fillNumerator,
    denominator: input.fillDenominator,
  };
};

type CrossJurisdictionCommittedProofRatioInput = {
  cumulativeFillRatio?: number | undefined;
  claimedRatio?: number | undefined;
  fillNumerator?: bigint | undefined;
  fillDenominator?: bigint | undefined;
  orderId?: string | undefined;
};

export function getCrossJurisdictionCommittedProofRatio(input: CrossJurisdictionCommittedProofRatioInput): number {
  const exactFillRatio = readCrossJurisdictionExactFillRatio(input, 'unknown');
  if (!exactFillRatio) {
    const coarseFillRatio = Math.max(clampFillRatio(input.cumulativeFillRatio), clampFillRatio(input.claimedRatio));
    if (coarseFillRatio > 0) {
      throw haltRuntimeFailure("CROSS_J_EXACT_FILL_RATIO_REQUIRED", `CROSS_J_EXACT_FILL_RATIO_REQUIRED:${input.orderId || 'unknown'}`);
    }
    return 0;
  }
  const derivedRatio = exactFillRatioToUint16(exactFillRatio);
  for (const [label, value] of [
    ['cumulativeFillRatio', input.cumulativeFillRatio],
    ['claimedRatio', input.claimedRatio],
  ] as const) {
    if (value !== undefined && clampFillRatio(value) !== derivedRatio) {
      throw haltRuntimeFailure("CROSS_J_COARSE_EXACT_RATIO_MISMATCH", `CROSS_J_COARSE_EXACT_RATIO_MISMATCH:${input.orderId || 'unknown'}:${label}:${value}:${derivedRatio}`);
    }
  }
  return derivedRatio;
}

export function getCrossJurisdictionCommittedFillAmounts(route: CrossJurisdictionSwapRoute): {
  sourceTotal: bigint;
  targetTotal: bigint;
  filledSourceAmount: bigint;
  filledTargetAmount: bigint;
  fillRatio: number;
} {
  const sourceTotal = BigInt(route.source.amount);
  const targetTotal = BigInt(route.target.amount);
  const exactFillRatio = readCrossJurisdictionExactFillRatio(route, route.orderId);
  const explicitAmounts = [
    route.filledSourceAmount,
    route.filledTargetAmount,
    route.sourceClaimed,
    route.targetClaimed,
  ].filter((amount): amount is bigint => amount !== undefined);
  if (!exactFillRatio && explicitAmounts.some(amount => amount !== 0n)) {
    throw haltRuntimeFailure("CROSS_J_EXACT_FILL_RATIO_REQUIRED", `CROSS_J_EXACT_FILL_RATIO_REQUIRED:${route.orderId}`);
  }
  const exactSourceAmount = exactFillRatio
    ? scaleByExactRatio(sourceTotal, exactFillRatio.numerator, exactFillRatio.denominator)
    : 0n;
  const exactTargetAmount = exactFillRatio
    ? scaleByExactRatio(targetTotal, exactFillRatio.numerator, exactFillRatio.denominator)
    : 0n;
  const fillRatio = getCrossJurisdictionCommittedProofRatio(route);
  for (const [label, actual, expected] of [
    ['filledSourceAmount', route.filledSourceAmount, exactSourceAmount],
    ['filledTargetAmount', route.filledTargetAmount, exactTargetAmount],
    ['sourceClaimed', route.sourceClaimed, exactSourceAmount],
    ['targetClaimed', route.targetClaimed, exactTargetAmount],
  ] as const) {
    if (actual !== undefined && actual !== expected) {
      throw haltRuntimeFailure("CROSS_J_COMMITTED_AMOUNT_MISMATCH", `CROSS_J_COMMITTED_AMOUNT_MISMATCH:${route.orderId}:${label}:${actual}:${expected}`);
    }
  }
  return {
    sourceTotal,
    targetTotal,
    filledSourceAmount: exactSourceAmount,
    filledTargetAmount: exactTargetAmount,
    fillRatio,
  };
}

/** Terminal test for Hub-internal fill progress, shared by book owner and source Hub. */
export const isCrossJurisdictionFillTerminal = (
  route: CrossJurisdictionSwapRoute,
  input: {
    nextRatio: number;
    cancelRemainder?: boolean | undefined;
  },
): boolean => {
  const committed = getCrossJurisdictionCommittedFillAmounts(route);
  return (
    input.nextRatio >= CROSS_J_MAX_FILL_RATIO ||
    committed.filledSourceAmount >= BigInt(route.source.amount) ||
    committed.filledTargetAmount >= BigInt(route.target.amount) ||
    Boolean(input.cancelRemainder)
  );
};

const normalizeOptionalAddress = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^0x[0-9a-f]{40}$/.test(value.trim().toLowerCase())) {
    throw rejectFailure('CROSS_J_DOMAIN_ADDRESS_INVALID');
  }
  return value.trim().toLowerCase();
};

const normalizeStackRef = (value: unknown): string =>
  String(value ?? '').trim().toLowerCase();

const defaultAssetRef = (jurisdiction: string, tokenId: number): string =>
  `${normalizeStackRef(jurisdiction)}:${Math.floor(Number(tokenId))}`;

const normalizeCrossJurisdictionRouteDomain = (
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionRouteDomain => {
  const sourceStackId = normalizeStackRef(route.domain?.sourceStackId || route.source.jurisdiction);
  const targetStackId = normalizeStackRef(route.domain?.targetStackId || route.target.jurisdiction);
  const sourceEntityRegistryAddress = normalizeOptionalAddress(route.domain?.sourceEntityRegistryAddress);
  const targetEntityRegistryAddress = normalizeOptionalAddress(route.domain?.targetEntityRegistryAddress);
  const sourceClauseEvaluatorAddress = normalizeOptionalAddress(route.domain?.sourceClauseEvaluatorAddress);
  const targetClauseEvaluatorAddress = normalizeOptionalAddress(route.domain?.targetClauseEvaluatorAddress);
  return {
    protocol: 'xln-cross-j',
    hashSchema: 'route-domain',
    sourceStackId,
    targetStackId,
    ...(sourceEntityRegistryAddress ? { sourceEntityRegistryAddress } : {}),
    ...(targetEntityRegistryAddress ? { targetEntityRegistryAddress } : {}),
    ...(sourceClauseEvaluatorAddress ? { sourceClauseEvaluatorAddress } : {}),
    ...(targetClauseEvaluatorAddress ? { targetClauseEvaluatorAddress } : {}),
    sourceAssetRef: String(route.domain?.sourceAssetRef || defaultAssetRef(route.source.jurisdiction, route.source.tokenId)).trim().toLowerCase(),
    targetAssetRef: String(route.domain?.targetAssetRef || defaultAssetRef(route.target.jurisdiction, route.target.tokenId)).trim().toLowerCase(),
  };
};

const normalizeCrossJurisdictionTimePolicy = (
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionTimePolicy => {
  const runtimeExpiresAtMs = Math.floor(Number(route.timePolicy?.runtimeExpiresAtMs ?? route.expiresAt ?? 0));
  if (!Number.isFinite(runtimeExpiresAtMs) || runtimeExpiresAtMs < 0) {
    throw haltRuntimeFailure("CROSS_J_TIME_POLICY_EXPIRES_INVALID", `CROSS_J_TIME_POLICY_EXPIRES_INVALID:${route.orderId}`);
  }
  return {
    runtimeClock: 'unix_ms',
    settlementClock: 'unix_seconds',
    deadlineConversion: 'floor_ms_to_unix_seconds',
    runtimeExpiresAtMs,
    finalityPolicy: 'absolute_pull_deadlines',
  };
};

function withCrossJurisdictionPolicyDefaults(
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute & {
  domain: CrossJurisdictionRouteDomain;
  timePolicy: CrossJurisdictionTimePolicy;
} {
  const sourceDisputeConfig = canonicalAccountDisputeConfig(route.sourceDisputeConfig);
  const targetDisputeConfig = canonicalAccountDisputeConfig(route.targetDisputeConfig);
  return {
    ...route,
    sourceDisputeConfig,
    targetDisputeConfig,
    riskMode: route.riskMode || 'fully_collateralized',
    domain: normalizeCrossJurisdictionRouteDomain(route),
    timePolicy: normalizeCrossJurisdictionTimePolicy(route),
  };
}

function assertCrossJurisdictionRiskPolicy(route: CrossJurisdictionSwapRoute): void {
  const riskMode = route.riskMode || 'fully_collateralized';
  if (riskMode !== 'fully_collateralized') {
    throw haltRuntimeFailure("CROSS_J_RISK_MODE_UNSUPPORTED", `CROSS_J_RISK_MODE_UNSUPPORTED:${route.orderId}:${riskMode}`);
  }
}

export function validateCrossJurisdictionFillProgress(
  route: CrossJurisdictionSwapRoute,
  input: CrossJurisdictionFillProgressInput,
): { ok: true; value: CrossJurisdictionFillProgress } | { ok: false; error: string } {
  const previousSeq = Math.max(0, Math.floor(Number(route.fillSeq ?? 0) || 0));
  const nextSeq = input.fillSeq === undefined ? previousSeq + 1 : Math.floor(Number(input.fillSeq));
  if (!Number.isInteger(nextSeq) || nextSeq !== previousSeq + 1) {
    return { ok: false, error: `bad seq ${input.fillSeq}, expected ${previousSeq + 1}` };
  }

  let exactFillRatio: CrossJurisdictionExactFillRatio | undefined;
  try {
    exactFillRatio = readCrossJurisdictionExactFillRatio(input, route.orderId);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!exactFillRatio) {
    return { ok: false, error: `CROSS_J_EXACT_FILL_RATIO_REQUIRED:${route.orderId}` };
  }
  const previousExact = readCrossJurisdictionExactFillRatio(route, route.orderId);
  const previousRatio = getCrossJurisdictionCommittedProofRatio(route);
  const nextRatio = getCrossJurisdictionCommittedProofRatio({
    orderId: route.orderId,
    cumulativeFillRatio: input.cumulativeFillRatio,
    fillNumerator: input.fillNumerator,
    fillDenominator: input.fillDenominator,
  });
  const executionAdvanced =
    input.cumulativeExecutionSourceAmount !== undefined &&
    input.cumulativeExecutionTargetAmount !== undefined &&
    input.cumulativeExecutionSourceAmount > (route.executionSourceAmount ?? 0n) &&
    input.cumulativeExecutionTargetAmount > (route.executionTargetAmount ?? 0n) &&
    input.cumulativeExecutionSourceAmount <= BigInt(route.source.amount) &&
    input.cumulativeExecutionTargetAmount <= BigInt(route.target.amount);
  const subStepAdvance =
    nextRatio === previousRatio &&
    executionAdvanced &&
    (previousExact
      ? exactFillRatio.numerator * previousExact.denominator === previousExact.numerator * exactFillRatio.denominator
      : nextRatio === 0);
  if (nextRatio <= previousRatio && !subStepAdvance) {
    return { ok: false, error: `non-monotonic ratio ${nextRatio} <= ${previousRatio}` };
  }

  const sourceTotal = BigInt(route.source.amount);
  const targetTotal = BigInt(route.target.amount);
  if (sourceTotal <= 0n || targetTotal <= 0n) {
    return { ok: false, error: 'invalid route amount' };
  }

  const committedFill = getCrossJurisdictionCommittedFillAmounts(route);
  const previousSourceAmount = committedFill.filledSourceAmount;
  const previousTargetAmount = committedFill.filledTargetAmount;
  // Runtime order progress is exact. `cumulativeFillRatio` is the coarse
  // uint16 projection used by hash-ladder/dispute plumbing; it must not round
  // economic amounts inside the committed orderbook path.
  const cumulativeSourceAmount = scaleByExactRatio(sourceTotal, exactFillRatio.numerator, exactFillRatio.denominator);
  const cumulativeTargetAmount = scaleByExactRatio(targetTotal, exactFillRatio.numerator, exactFillRatio.denominator);
  const incrementalSourceAmount = cumulativeSourceAmount - previousSourceAmount;
  const incrementalTargetAmount = cumulativeTargetAmount - previousTargetAmount;
  if (!subStepAdvance && (incrementalSourceAmount <= 0n || incrementalTargetAmount <= 0n)) {
    return { ok: false, error: 'no incremental amount' };
  }

  if (input.cumulativeSourceAmount !== undefined && input.cumulativeSourceAmount !== cumulativeSourceAmount) {
    return {
      ok: false,
      error: `cumulative source mismatch: expected ${cumulativeSourceAmount}, got ${input.cumulativeSourceAmount} ` +
        `(previous=${previousSourceAmount}, total=${sourceTotal}, ratio=${nextRatio}, ` +
        `exact=${exactFillRatio ? `${exactFillRatio.numerator}/${exactFillRatio.denominator}` : 'none'})`,
    };
  }
  if (input.cumulativeTargetAmount !== undefined && input.cumulativeTargetAmount !== cumulativeTargetAmount) {
    return { ok: false, error: `cumulative target mismatch: expected ${cumulativeTargetAmount}, got ${input.cumulativeTargetAmount}` };
  }
  if (input.incrementalSourceAmount !== undefined && input.incrementalSourceAmount !== incrementalSourceAmount) {
    return { ok: false, error: `incremental source mismatch: expected ${incrementalSourceAmount}, got ${input.incrementalSourceAmount}` };
  }
  if (input.incrementalTargetAmount !== undefined && input.incrementalTargetAmount !== incrementalTargetAmount) {
    return { ok: false, error: `incremental target mismatch: expected ${incrementalTargetAmount}, got ${input.incrementalTargetAmount}` };
  }
  return {
    ok: true,
    value: {
      fillSeq: nextSeq,
      previousRatio,
      nextRatio,
      fillNumerator: exactFillRatio.numerator,
      fillDenominator: exactFillRatio.denominator,
      previousSourceAmount,
      previousTargetAmount,
      cumulativeSourceAmount,
      cumulativeTargetAmount,
      incrementalSourceAmount,
      incrementalTargetAmount,
    },
  };
}

function withCrossJurisdictionFillProgress(
  route: CrossJurisdictionSwapRoute,
  fill: CrossJurisdictionFillProgress,
  updatedAt: number,
): CrossJurisdictionSwapRoute {
  return {
    ...route,
    fillSeq: fill.fillSeq,
    cumulativeFillRatio: fill.nextRatio,
    fillNumerator: fill.fillNumerator,
    fillDenominator: fill.fillDenominator,
    claimedRatio: fill.nextRatio,
    filledSourceAmount: fill.cumulativeSourceAmount,
    filledTargetAmount: fill.cumulativeTargetAmount,
    sourceClaimed: fill.cumulativeSourceAmount,
    targetClaimed: fill.cumulativeTargetAmount,
    status: fill.nextRatio >= CROSS_J_MAX_FILL_RATIO ? 'clear_requested' : 'partially_filled',
    updatedAt,
  };
}

function requireCrossJurisdictionFillProgress(
  route: CrossJurisdictionSwapRoute,
  input: CrossJurisdictionFillProgressInput,
  errorPrefix: string,
): CrossJurisdictionFillProgress {
  const validatedFill = validateCrossJurisdictionFillProgress(route, input);
  if (!validatedFill.ok) {
    throw haltRuntimeFailure(errorPrefix, `${errorPrefix}: route=${route.orderId} ${validatedFill.error}`);
  }
  return validatedFill.value;
}

export function applyCrossJurisdictionFillProgress(
  route: CrossJurisdictionSwapRoute,
  input: CrossJurisdictionFillProgressInput,
  updatedAt: number,
  errorPrefix: string,
): CrossJurisdictionSwapRoute {
  return withCrossJurisdictionFillProgress(
    route,
    requireCrossJurisdictionFillProgress(route, input, errorPrefix),
    updatedAt,
  );
}

const normalizeJurisdiction = (value: string): string => String(value || '').trim().toLowerCase();
const ROUTE_HASH_ABI_TYPES = [
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'uint256',
  'uint256',
  'string',
  'string',
  'string',
  'uint256',
  'uint256',
  'bool',
  'int256',
  'uint256',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'string',
  'uint256',
  'string',
  'uint32',
  'uint32',
  'uint32',
  'uint32',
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
  return {
    ...route,
    cumulativeFillRatio: proof.fillRatio,
    fillNumerator: BigInt(proof.fillRatio),
    fillDenominator: BigInt(CROSS_J_MAX_FILL_RATIO),
    claimedRatio: proof.fillRatio,
    filledSourceAmount: proof.cumulativeSourceAmount,
    filledTargetAmount: proof.cumulativeTargetAmount,
    sourceClaimed: proof.cumulativeSourceAmount,
    targetClaimed: proof.cumulativeTargetAmount,
    updatedAt,
  };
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

const cloneCrossJurisdictionRouteDomain = (
  domain: CrossJurisdictionRouteDomain | undefined,
): CrossJurisdictionRouteDomain | undefined => {
  if (!domain) return undefined;
  return {
    protocol: 'xln-cross-j',
    hashSchema: 'route-domain',
    sourceStackId: String(domain.sourceStackId || ''),
    targetStackId: String(domain.targetStackId || ''),
    ...(domain.sourceEntityRegistryAddress ? { sourceEntityRegistryAddress: String(domain.sourceEntityRegistryAddress) } : {}),
    ...(domain.targetEntityRegistryAddress ? { targetEntityRegistryAddress: String(domain.targetEntityRegistryAddress) } : {}),
    ...(domain.sourceClauseEvaluatorAddress ? { sourceClauseEvaluatorAddress: String(domain.sourceClauseEvaluatorAddress) } : {}),
    ...(domain.targetClauseEvaluatorAddress ? { targetClauseEvaluatorAddress: String(domain.targetClauseEvaluatorAddress) } : {}),
    sourceAssetRef: String(domain.sourceAssetRef || ''),
    targetAssetRef: String(domain.targetAssetRef || ''),
  };
};

const cloneCrossJurisdictionTimePolicy = (
  policy: CrossJurisdictionTimePolicy | undefined,
): CrossJurisdictionTimePolicy | undefined => {
  if (!policy) return undefined;
  return {
    runtimeClock: 'unix_ms',
    settlementClock: 'unix_seconds',
    deadlineConversion: 'floor_ms_to_unix_seconds',
    runtimeExpiresAtMs: Number(policy.runtimeExpiresAtMs || 0),
    finalityPolicy: 'absolute_pull_deadlines',
  };
};

export function cloneCrossJurisdictionRoute(route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute {
  const clone: CrossJurisdictionSwapRoute = {
    orderId: String(route.orderId || ''),
    makerEntityId: String(route.makerEntityId || ''),
    hubEntityId: String(route.hubEntityId || ''),
    source: cloneCrossJurisdictionSwapLeg(route.source),
    target: cloneCrossJurisdictionSwapLeg(route.target),
    sourceDisputeConfig: {
      leftResponseSeconds: Number(route.sourceDisputeConfig.leftResponseSeconds),
      rightResponseSeconds: Number(route.sourceDisputeConfig.rightResponseSeconds),
    },
    targetDisputeConfig: {
      leftResponseSeconds: Number(route.targetDisputeConfig.leftResponseSeconds),
      rightResponseSeconds: Number(route.targetDisputeConfig.rightResponseSeconds),
    },
    status: requireCrossJurisdictionSwapStatus(route.status),
    createdAt: Number(route.createdAt || 0),
    updatedAt: Number(route.updatedAt || 0),
  };
  const routeHash = optionalString(route.routeHash);
  const bookOwnerEntityId = optionalString(route.bookOwnerEntityId);
  const venueId = optionalString(route.venueId);
  const sourceSignerId = optionalString(route.sourceSignerId);
  const sourceHubSignerId = optionalString(route.sourceHubSignerId);
  const targetHubSignerId = optionalString(route.targetHubSignerId);
  const targetSignerId = optionalString(route.targetSignerId);
  const bookHubSignerId = optionalString(route.bookHubSignerId);
  const sourcePull = cloneCrossJurisdictionPullLeg(route.sourcePull);
  const targetPull = cloneCrossJurisdictionPullLeg(route.targetPull);
  const sourceCloseProof = route.sourceCloseProof
    ? cloneCrossJurisdictionCloseProof(route.sourceCloseProof)
    : undefined;
  const targetCloseProof = route.targetCloseProof
    ? cloneCrossJurisdictionCloseProof(route.targetCloseProof)
    : undefined;
  const priceTicks = optionalBigInt(route.priceTicks);
  const fillSeq = optionalNumber(route.fillSeq);
  const cumulativeFillRatio = optionalNumber(route.cumulativeFillRatio);
  const fillNumerator = optionalBigInt(route.fillNumerator);
  const fillDenominator = optionalBigInt(route.fillDenominator);
  const filledSourceAmount = optionalBigInt(route.filledSourceAmount);
  const filledTargetAmount = optionalBigInt(route.filledTargetAmount);
  const executionSourceAmount = optionalBigInt(route.executionSourceAmount);
  const executionTargetAmount = optionalBigInt(route.executionTargetAmount);
  const pendingClearRequestedAt = optionalNumber(route.pendingClearRequestedAt);
  const domain = cloneCrossJurisdictionRouteDomain(route.domain);
  const timePolicy = cloneCrossJurisdictionTimePolicy(route.timePolicy);
  const claimedRatio = optionalNumber(route.claimedRatio);
  const sourceRegistryFillRatio = optionalNumber(route.sourceRegistryFillRatio);
  const targetRegistryFillRatio = optionalNumber(route.targetRegistryFillRatio);
  const sourceClaimed = optionalBigInt(route.sourceClaimed);
  const targetClaimed = optionalBigInt(route.targetClaimed);
  const expiresAt = optionalNumber(route.expiresAt);
  const settledAt = optionalNumber(route.settledAt);
  const error = optionalString(route.error);
  const memo = optionalString(route.memo);

  if (routeHash) clone.routeHash = routeHash;
  if (bookOwnerEntityId) clone.bookOwnerEntityId = bookOwnerEntityId;
  if (venueId) clone.venueId = venueId;
  if (sourceSignerId) clone.sourceSignerId = sourceSignerId;
  if (sourceHubSignerId) clone.sourceHubSignerId = sourceHubSignerId;
  if (targetHubSignerId) clone.targetHubSignerId = targetHubSignerId;
  if (targetSignerId) clone.targetSignerId = targetSignerId;
  if (bookHubSignerId) clone.bookHubSignerId = bookHubSignerId;
  if (sourcePull) clone.sourcePull = sourcePull;
  if (targetPull) clone.targetPull = targetPull;
  if (sourceCloseProof) clone.sourceCloseProof = sourceCloseProof;
  if (targetCloseProof) clone.targetCloseProof = targetCloseProof;
  if (priceTicks !== undefined) clone.priceTicks = priceTicks;
  if (fillSeq !== undefined) clone.fillSeq = fillSeq;
  if (cumulativeFillRatio !== undefined) clone.cumulativeFillRatio = cumulativeFillRatio;
  if (fillNumerator !== undefined) clone.fillNumerator = fillNumerator;
  if (fillDenominator !== undefined) clone.fillDenominator = fillDenominator;
  if (filledSourceAmount !== undefined) clone.filledSourceAmount = filledSourceAmount;
  if (filledTargetAmount !== undefined) clone.filledTargetAmount = filledTargetAmount;
  if (executionSourceAmount !== undefined) clone.executionSourceAmount = executionSourceAmount;
  if (executionTargetAmount !== undefined) clone.executionTargetAmount = executionTargetAmount;
  if (pendingClearRequestedAt !== undefined) clone.pendingClearRequestedAt = pendingClearRequestedAt;
  if (domain) clone.domain = domain;
  if (timePolicy) clone.timePolicy = timePolicy;
  if (route.clearingPolicy) clone.clearingPolicy = route.clearingPolicy;
  if (route.riskMode) clone.riskMode = route.riskMode;
  if (claimedRatio !== undefined) clone.claimedRatio = claimedRatio;
  if (sourceRegistryFillRatio !== undefined) clone.sourceRegistryFillRatio = sourceRegistryFillRatio;
  if (targetRegistryFillRatio !== undefined) clone.targetRegistryFillRatio = targetRegistryFillRatio;
  if (route.sourceRegistryRecord) {
    clone.sourceRegistryRecord = {
      fillRatio: route.sourceRegistryRecord.fillRatio,
      revealedAt: route.sourceRegistryRecord.revealedAt,
    };
  }
  if (route.targetRegistryRecord) {
    clone.targetRegistryRecord = {
      fillRatio: route.targetRegistryRecord.fillRatio,
      revealedAt: route.targetRegistryRecord.revealedAt,
    };
  }
  if (route.pendingSourceRegistryReveal) {
    clone.pendingSourceRegistryReveal = {
      fillRatio: route.pendingSourceRegistryReveal.fillRatio,
      fullSecret: route.pendingSourceRegistryReveal.fullSecret,
      reveals: [...route.pendingSourceRegistryReveal.reveals] as [string, string, string, string],
    };
  }
  if (route.pendingTargetRegistryReveal) {
    clone.pendingTargetRegistryReveal = {
      fillRatio: route.pendingTargetRegistryReveal.fillRatio,
      fullSecret: route.pendingTargetRegistryReveal.fullSecret,
      reveals: [...route.pendingTargetRegistryReveal.reveals] as [string, string, string, string],
    };
  }
  if (sourceClaimed !== undefined) clone.sourceClaimed = sourceClaimed;
  if (targetClaimed !== undefined) clone.targetClaimed = targetClaimed;
  if (expiresAt !== undefined) clone.expiresAt = expiresAt;
  if (settledAt !== undefined) clone.settledAt = settledAt;
  if (error) clone.error = error;
  if (memo) clone.memo = memo;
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
  const clone: CrossJurisdictionBookAdmission = {
    orderId: String(admission.orderId || ''),
    routeHash: String(admission.routeHash || ''),
    sourceEntityId: String(admission.sourceEntityId || ''),
    bookOwnerEntityId: String(admission.bookOwnerEntityId || ''),
    status: requireCrossJurisdictionBookStatus(admission.status),
    route: cloneCrossJurisdictionRoute(admission.route),
    updatedAt: Number(admission.updatedAt || 0),
  };
  const admittedAt = optionalNumber(admission.admittedAt);
  const resolvingAt = optionalNumber(admission.resolvingAt);
  const closedAt = optionalNumber(admission.closedAt);
  const closeReason = optionalString(admission.closeReason);
  if (admittedAt !== undefined) clone.admittedAt = admittedAt;
  if (resolvingAt !== undefined) clone.resolvingAt = resolvingAt;
  if (closedAt !== undefined) clone.closedAt = closedAt;
  if (closeReason) clone.closeReason = closeReason;
  return clone;
}

const ROUTE_HASH_SCHEMAS = ROUTE_HASH_ABI_TYPES.map(abiSchemaFromType);

export function deriveCrossJurisdictionRouteHash(route: CrossJurisdictionSwapRoute): string {
  const policyRoute = withCrossJurisdictionPolicyDefaults(route);
  const { domain, timePolicy } = policyRoute;
  return ethers.keccak256(encodeAbiParams(
    ROUTE_HASH_SCHEMAS,
    [
      String(policyRoute.orderId || ''),
      toEntityId(policyRoute.bookOwnerEntityId || policyRoute.source.counterpartyEntityId || policyRoute.hubEntityId),
      String(policyRoute.venueId || ''),
      toEntityId(policyRoute.makerEntityId),
      toEntityId(policyRoute.hubEntityId),
      String(policyRoute.sourceSignerId || '').toLowerCase(),
      String(policyRoute.sourceHubSignerId || '').toLowerCase(),
      String(policyRoute.targetHubSignerId || '').toLowerCase(),
      String(policyRoute.targetSignerId || '').toLowerCase(),
      String(policyRoute.bookHubSignerId || '').toLowerCase(),
      normalizeJurisdiction(policyRoute.source.jurisdiction),
      toEntityId(policyRoute.source.entityId),
      toEntityId(policyRoute.source.counterpartyEntityId),
      String(Math.floor(Number(policyRoute.source.tokenId))),
      BigInt(policyRoute.source.amount),
      normalizeJurisdiction(policyRoute.target.jurisdiction),
      toEntityId(policyRoute.target.entityId),
      toEntityId(policyRoute.target.counterpartyEntityId),
      String(Math.floor(Number(policyRoute.target.tokenId))),
      BigInt(policyRoute.target.amount),
      policyRoute.priceTicks !== undefined,
      BigInt(policyRoute.priceTicks ?? 0n),
      BigInt(Math.floor(Number(policyRoute.expiresAt ?? 0))),
      String(policyRoute.riskMode || ''),
      domain.protocol,
      domain.hashSchema,
      domain.sourceStackId,
      domain.targetStackId,
      domain.sourceEntityRegistryAddress || '',
      domain.targetEntityRegistryAddress || '',
      domain.sourceClauseEvaluatorAddress || '',
      domain.targetClauseEvaluatorAddress || '',
      domain.sourceAssetRef,
      domain.targetAssetRef,
      timePolicy.runtimeClock,
      timePolicy.settlementClock,
      timePolicy.deadlineConversion,
      BigInt(timePolicy.runtimeExpiresAtMs),
      timePolicy.finalityPolicy,
      policyRoute.sourceDisputeConfig.leftResponseSeconds,
      policyRoute.sourceDisputeConfig.rightResponseSeconds,
      policyRoute.targetDisputeConfig.leftResponseSeconds,
      policyRoute.targetDisputeConfig.rightResponseSeconds,
    ],
  ));
}

/** Non-throwing 42-field opening route-hash check for replay admission. */
export function verifyCrossJurisdictionRouteHashMatches(
  route: CrossJurisdictionSwapRoute | undefined,
  expectedRouteHash: string,
): boolean {
  if (!route || typeof route !== 'object' || typeof expectedRouteHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(expectedRouteHash)) {
    return false;
  }
  try {
    return deriveCrossJurisdictionRouteHash(route).toLowerCase() === expectedRouteHash.toLowerCase();
  } catch {
    return false;
  }
}

function withCrossJurisdictionVenueDefaults(route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute {
  const bookOwnerEntityId = toEntityId(route.bookOwnerEntityId || deriveCanonicalCrossJurisdictionBookOwner(route));
  const venueId = route.venueId || deriveCanonicalCrossJurisdictionVenueId(route);
  return {
    ...route,
    bookOwnerEntityId,
    venueId,
    hubEntityId: route.hubEntityId || bookOwnerEntityId,
  };
}

export function withCanonicalCrossJurisdictionRouteHash(route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute {
  const withDefaults = withCrossJurisdictionPolicyDefaults(withCrossJurisdictionVenueDefaults(route));
  assertCrossJurisdictionRiskPolicy(withDefaults);
  assertCrossJDeadlines(withDefaults);
  const routeHash = deriveCrossJurisdictionRouteHash(withDefaults);
  if (withDefaults.routeHash && String(withDefaults.routeHash).toLowerCase() !== routeHash.toLowerCase()) {
    throw haltRuntimeFailure("CROSS_J_ROUTE_HASH_MISMATCH", `CROSS_J_ROUTE_HASH_MISMATCH:${route.orderId}`);
  }
  return { ...withDefaults, routeHash };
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
  // The signed route expiry deterministically seals both Pull deadlines. The
  // route hash already commits expiry; no hub-selected clock can replace it.
  const canonicalRoute = withCanonicalCrossJurisdictionRouteHash(route);
  const marketExpiresAt = Number(canonicalRoute.expiresAt);
  if (!Number.isFinite(marketExpiresAt) || marketExpiresAt <= now) {
    throw haltRuntimeFailure("CROSS_J_EXPIRES_AT_INVALID", `CROSS_J_EXPIRES_AT_INVALID:${route.orderId}`);
  }
  assertCrossJurisdictionAssetRouteIsUseful(canonicalRoute);
  const privateSeed = deriveCrossJurisdictionPrivateSeed(options.runtimeSeed, canonicalRoute);
  const proof = deriveCrossJurisdictionHashLadderProof(canonicalRoute, privateSeed);
  const sourceAmount = BigInt(canonicalRoute.source.amount);
  const targetAmount = BigInt(canonicalRoute.target.amount);
  const deadlines = parseCrossJDeadlines(canonicalRoute);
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
    expiresAt: marketExpiresAt,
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
