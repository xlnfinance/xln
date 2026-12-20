import { normalizeEntityRef } from '../../entity/tx/account-key';
import { haltRuntimeFailure } from '../../protocol/errors/failure-taxonomy';
import {
  CROSS_J_MAX_FILL_RATIO,
  cloneCrossJurisdictionBookAdmission,
  cloneCrossJurisdictionRoute,
  compareCrossJurisdictionRouteStatus,
  deriveCanonicalCrossJurisdictionMarket,
  getCrossJurisdictionCommittedFillAmounts,
  isCrossJurisdictionRouteExpired,
  isCrossJurisdictionTerminalStatus,
  withCanonicalCrossJurisdictionRouteHash,
} from './index';
import {
  createEmptyEntityCollectionCandidate,
  getEntityCollectionValueForWrite,
} from '../../entity/state/persistent-collection-map';
import {
  baseAmountFromLotsForDecimals,
  computePriceTicksForBaseQuote,
  crossJurisdictionExecutableQtyLotsForDimensions,
  getSwapPairDimensions,
  ORDERBOOK_PRICE_SCALE,
  quoteAmountFromWeightedLotsForDecimals,
} from '../../books/swap';
import { getSwapPairOrientation, getTokenInfo, isLiquidSwapToken } from '../../account/utils';
import {
  deriveExactSwapFillRatio,
  exactFillRatioToUint16,
  type NormalizedOrderbookOffer,
} from '../../books/swap/swap-execution';
import type { CrossJurisdictionBookAdmission, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityState } from '../../entity/types';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';

/** Hub-local notional ceiling; it bounds one uint16 projection step to < $100. */
export const CROSS_J_BOOK_MAX_USD_MICROS = 6_500_000n * 1_000_000n;

const ceilDiv = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator < 0n || denominator <= 0n) throw new Error('CROSS_J_USD_DIVISION_INVALID');
  return numerator === 0n ? 0n : (numerator + denominator - 1n) / denominator;
};

const internalUsdPrice = (
  state: EntityState,
  tokenId: number,
): bigint | null => {
  if (isLiquidSwapToken(tokenId)) return ORDERBOOK_PRICE_SCALE;
  const ext = state.orderbookExt;
  if (!ext) return null;
  const referenceTokenId = Number(ext.hubProfile.referenceTokenId);
  if (!isLiquidSwapToken(referenceTokenId)) {
    throw new Error(`CROSS_J_BOOK_USD_REFERENCE_INVALID:token=${referenceTokenId}`);
  }
  const pair = getSwapPairOrientation(tokenId, referenceTokenId);
  const priceTicks = ext.books.get(pair.pairId)?.lastAcceptedUsdAskPriceTicks ?? 0n;
  return priceTicks > 0n ? priceTicks : null;
};

const usdMicrosAtPrice = (tokenId: number, amount: bigint, priceTicks: bigint): bigint => {
  if (amount <= 0n) throw new Error(`CROSS_J_BOOK_USD_AMOUNT_INVALID:token=${tokenId}`);
  const decimals = getTokenInfo(tokenId).decimals;
  return ceilDiv(
    amount * priceTicks * 1_000_000n,
    (10n ** BigInt(decimals)) * ORDERBOOK_PRICE_SCALE,
  );
};

export const crossJurisdictionLegUsdMicros = (
  state: EntityState,
  tokenId: number,
  amount: bigint,
): bigint => {
  const priceTicks = internalUsdPrice(state, tokenId);
  if (priceTicks === null) throw new Error(`CROSS_J_USD_PRICE_UNAVAILABLE:token=${tokenId}`);
  return usdMicrosAtPrice(tokenId, amount, priceTicks);
};

export const getCrossJurisdictionLegUsdCapError = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  role: 'source' | 'target',
): string | null => {
  // tokenId is jurisdiction-local. Reading both route legs through one
  // EntityState silently interprets the remote token catalog as the local one
  // (or invents a missing price). Each Hub therefore checks only the leg on
  // which it bears uint16 rounding risk, using its own persisted authority ask.
  // Once a local authority price exists, the atomic opening makes both Hub
  // Account legs enforce their own cap without an oracle or cross-state read.
  // Before the first price, admission remains intentionally permissionless:
  // price discovery must not become an availability dependency for swaps.
  const leg = role === 'source' ? route.source : route.target;
  const tokenId = Number(leg.tokenId);
  const priceTicks = internalUsdPrice(state, tokenId);
  if (priceTicks === null) return null;
  const usdMicros = usdMicrosAtPrice(tokenId, BigInt(leg.amount), priceTicks);
  if (usdMicros > CROSS_J_BOOK_MAX_USD_MICROS) {
    return `CROSS_J_BOOK_USD_CAP_EXCEEDED:order=${route.orderId}:leg=${role}:usdMicros=${usdMicros}:cap=${CROSS_J_BOOK_MAX_USD_MICROS}`;
  }
  return null;
};

export const getCrossJurisdictionLocalUsdCapError = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): string | null => {
  const entityId = normalizeEntityRef(state.entityId);
  const localStack = getJurisdictionStackId(state.config.jurisdiction).toLowerCase();
  const roles: Array<'source' | 'target'> = [];
  if (
    entityId === normalizeEntityRef(route.source.counterpartyEntityId)
    && localStack === String(route.source.jurisdiction).toLowerCase()
  ) roles.push('source');
  if (
    entityId === normalizeEntityRef(route.target.entityId)
    && localStack === String(route.target.jurisdiction).toLowerCase()
  ) roles.push('target');
  const [soleRole] = roles;
  if (roles.length === 1 && soleRole) {
    return getCrossJurisdictionLegUsdCapError(state, route, soleRole);
  }
  return `CROSS_J_BOOK_USD_VALIDATOR_LEG_INVALID:order=${route.orderId}:entity=${entityId}:stack=${localStack}:matches=${roles.length}`;
};

/** Expected Hub business rejection, never a deterministic Runtime fault. */
export const isCrossJurisdictionBookRiskRejection = (error: string | null): boolean =>
  Boolean(error?.startsWith('CROSS_J_BOOK_USD_CAP_EXCEEDED:'));

const mergeAdmissionRoute = (
  existing: CrossJurisdictionSwapRoute | undefined,
  next: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute => {
  const canonicalNext = cloneCrossJurisdictionRoute(next);
  if (!existing) return canonicalNext;

  const canonicalExisting = cloneCrossJurisdictionRoute(existing);
  if (isCrossJurisdictionTerminalStatus(canonicalExisting.status)) {
    return canonicalExisting;
  }
  const merged: CrossJurisdictionSwapRoute = {
    ...canonicalExisting,
    ...canonicalNext,
  };
  if (compareCrossJurisdictionRouteStatus(canonicalExisting.status, canonicalNext.status) < 0) {
    merged.status = canonicalExisting.status;
  }
  if (
    canonicalExisting.fillSeq !== undefined &&
    (canonicalNext.fillSeq === undefined || canonicalExisting.fillSeq > canonicalNext.fillSeq)
  ) {
    merged.fillSeq = canonicalExisting.fillSeq;
    if (canonicalExisting.cumulativeFillRatio !== undefined) {
      merged.cumulativeFillRatio = canonicalExisting.cumulativeFillRatio;
    }
    if (canonicalExisting.fillNumerator !== undefined) merged.fillNumerator = canonicalExisting.fillNumerator;
    if (canonicalExisting.fillDenominator !== undefined) merged.fillDenominator = canonicalExisting.fillDenominator;
    if (canonicalExisting.filledSourceAmount !== undefined) {
      merged.filledSourceAmount = canonicalExisting.filledSourceAmount;
    }
    if (canonicalExisting.filledTargetAmount !== undefined) {
      merged.filledTargetAmount = canonicalExisting.filledTargetAmount;
    }
    if (canonicalExisting.executionSourceAmount !== undefined) {
      merged.executionSourceAmount = canonicalExisting.executionSourceAmount;
    }
    if (canonicalExisting.executionTargetAmount !== undefined) {
      merged.executionTargetAmount = canonicalExisting.executionTargetAmount;
    }
  }
  if (canonicalExisting.sourceCloseProof && !merged.sourceCloseProof) {
    merged.sourceCloseProof = canonicalExisting.sourceCloseProof;
  }
  if (canonicalExisting.targetCloseProof && !merged.targetCloseProof) {
    merged.targetCloseProof = canonicalExisting.targetCloseProof;
  }
  if (canonicalExisting.settledAt !== undefined && merged.settledAt === undefined) {
    merged.settledAt = canonicalExisting.settledAt;
  }
  if (canonicalExisting.sourcePull && !merged.sourcePull) merged.sourcePull = canonicalExisting.sourcePull;
  if (canonicalExisting.targetPull && !merged.targetPull) merged.targetPull = canonicalExisting.targetPull;
  if (canonicalExisting.routeHash && !merged.routeHash) merged.routeHash = canonicalExisting.routeHash;
  return merged;
};

const ADMISSION_ROUTE_INDEX = Symbol('xln.cross-j.admission-route-index');

type EntityStateWithAdmissionRouteIndex = EntityState & {
  [ADMISSION_ROUTE_INDEX]?: Map<string, string>;
};

const admissionRouteIndexKey = (orderId: string, routeHash: string): string =>
  `${String(orderId || '')}\0${String(routeHash || '').toLowerCase()}`;

const readAdmissionRouteIndex = (
  state: EntityState,
): Map<string, string> | undefined =>
  (state as EntityStateWithAdmissionRouteIndex)[ADMISSION_ROUTE_INDEX];

const writeAdmissionRouteIndex = (
  state: EntityState,
  index: Map<string, string>,
): void => {
  Object.defineProperty(state, ADMISSION_ROUTE_INDEX, {
    value: index,
    configurable: true,
    writable: true,
    enumerable: false,
  });
};

const buildAdmissionRouteIndex = (state: EntityState): Map<string, string> => {
  const index = new Map<string, string>();
  for (const [primaryKey, admission] of state.crossJurisdictionBookAdmissions ?? []) {
    const key = admissionRouteIndexKey(
      admission.orderId || admission.route.orderId,
      admission.routeHash || admission.route.routeHash || '',
    );
    const existing = index.get(key);
    if (existing && existing !== primaryKey) {
      throw new Error(`CROSS_J_BOOK_ADMISSION_INDEX_CONFLICT:${key}`);
    }
    index.set(key, primaryKey);
  }
  writeAdmissionRouteIndex(state, index);
  return index;
};

const indexAdmission = (
  state: EntityState,
  primaryKey: string,
  admission: CrossJurisdictionBookAdmission,
): void => {
  const index = readAdmissionRouteIndex(state);
  if (!index) return;
  index.set(
    admissionRouteIndexKey(
      admission.orderId || admission.route.orderId,
      admission.routeHash || admission.route.routeHash || '',
    ),
    primaryKey,
  );
};

export const findCrossJurisdictionBookAdmissionKeyByRoute = (
  state: EntityState,
  orderId: string,
  routeHash: string,
): string | null =>
  (readAdmissionRouteIndex(state) ?? buildAdmissionRouteIndex(state))
    .get(admissionRouteIndexKey(orderId, routeHash)) ?? null;

export const forkCrossJurisdictionBookAdmissionIndex = (
  source: EntityState,
  target: EntityState,
): void => {
  const index = readAdmissionRouteIndex(source);
  if (index) writeAdmissionRouteIndex(target, new Map(index));
};

export const crossJurisdictionBookAdmissionKeyFor = (sourceEntityId: string, orderId: string): string =>
  `${normalizeEntityRef(sourceEntityId)}:${String(orderId || '')}`;

export const crossJurisdictionBookAdmissionKey = (route: CrossJurisdictionSwapRoute): string =>
  crossJurisdictionBookAdmissionKeyFor(route.source.entityId, route.orderId);

export const crossJurisdictionBookOwnerRef = (route: CrossJurisdictionSwapRoute): string =>
  normalizeEntityRef(route.bookOwnerEntityId || route.source.counterpartyEntityId || route.hubEntityId || '');

export const mergeCrossJurisdictionBookAdmission = (
  currentEntityState: EntityState,
  route: CrossJurisdictionSwapRoute,
  now: number,
): CrossJurisdictionBookAdmission => {
  const canonicalRoute = withCanonicalCrossJurisdictionRouteHash(route);
  const key = crossJurisdictionBookAdmissionKey(canonicalRoute);
  currentEntityState.crossJurisdictionBookAdmissions ??=
    createEmptyEntityCollectionCandidate(cloneCrossJurisdictionBookAdmission);
  const existing = currentEntityState.crossJurisdictionBookAdmissions.get(key);
  const mergedRoute = mergeAdmissionRoute(existing?.route, canonicalRoute);
  const current: CrossJurisdictionBookAdmission = existing
    ? {
        ...existing,
        route: mergedRoute,
        updatedAt: now,
      }
    : {
        orderId: canonicalRoute.orderId,
        routeHash: canonicalRoute.routeHash || '',
        sourceEntityId: normalizeEntityRef(canonicalRoute.source.entityId),
        bookOwnerEntityId: crossJurisdictionBookOwnerRef(canonicalRoute),
        status: 'pending',
        route: mergedRoute,
        updatedAt: now,
      };
  currentEntityState.crossJurisdictionBookAdmissions.set(key, current);
  indexAdmission(currentEntityState, key, current);
  return current;
};

export const markCrossJurisdictionBookAdmissionResolving = (
  currentEntityState: EntityState,
  route: CrossJurisdictionSwapRoute,
  now: number,
): void => {
  const canonicalRoute = withCanonicalCrossJurisdictionRouteHash(route);
  const key = crossJurisdictionBookAdmissionKey(canonicalRoute);
  const admissions = currentEntityState.crossJurisdictionBookAdmissions;
  const admission = admissions
    ? getEntityCollectionValueForWrite(admissions, key)
    : undefined;
  if (!admission || admission.status === 'closed') return;
  admission.status = 'resolving';
  admission.resolvingAt = now;
  admission.updatedAt = now;
};

export const markCrossJurisdictionBookAdmissionClosed = (
  currentEntityState: EntityState,
  sourceEntityId: string,
  orderId: string,
  now: number,
  reason: string,
): void => {
  const key = crossJurisdictionBookAdmissionKeyFor(sourceEntityId, orderId);
  const admissions = currentEntityState.crossJurisdictionBookAdmissions;
  const admission = admissions
    ? getEntityCollectionValueForWrite(admissions, key)
    : undefined;
  if (!admission) return;
  admission.status = 'closed';
  admission.closedAt = now;
  admission.closeReason = reason;
  admission.updatedAt = now;
};

export const getCrossJurisdictionBookAdmissionError = (
  currentEntityState: EntityState,
  route: CrossJurisdictionSwapRoute,
  now: number,
): string | null => {
  const canonicalRoute = withCanonicalCrossJurisdictionRouteHash(route);
  const currentOwner = normalizeEntityRef(currentEntityState.entityId);
  const bookOwner = crossJurisdictionBookOwnerRef(canonicalRoute);
  if (bookOwner !== currentOwner) {
    return `CROSS_J_ORDER_WRONG_BOOK_OWNER: order=${canonicalRoute.orderId} owner=${bookOwner} current=${currentOwner}`;
  }
  if (!canonicalRoute.sourcePull || !canonicalRoute.targetPull) {
    return `CROSS_J_ORDER_LOCK_REF_MISSING: order=${canonicalRoute.orderId}`;
  }
  if (isCrossJurisdictionRouteExpired(canonicalRoute, now)) {
    return `CROSS_J_ORDER_ROUTE_EXPIRED: order=${canonicalRoute.orderId}`;
  }

  const key = crossJurisdictionBookAdmissionKey(canonicalRoute);
  const admission = currentEntityState.crossJurisdictionBookAdmissions?.get(key);
  if (!admission) return `CROSS_J_BOOK_ADMISSION_PENDING: order=${canonicalRoute.orderId} leg=both`;
  if (admission.status === 'closed') {
    return `CROSS_J_BOOK_ADMISSION_CLOSED: order=${canonicalRoute.orderId} reason=${admission.closeReason || ''}`;
  }
  if (admission.status === 'resolving') {
    return `CROSS_J_BOOK_ADMISSION_RESOLVING: order=${canonicalRoute.orderId}`;
  }
  if (
    admission.orderId !== canonicalRoute.orderId ||
    admission.routeHash.toLowerCase() !== (canonicalRoute.routeHash || '').toLowerCase() ||
    normalizeEntityRef(admission.bookOwnerEntityId) !== bookOwner
  ) {
    return `CROSS_J_BOOK_ADMISSION_ROUTE_MISMATCH: order=${canonicalRoute.orderId}`;
  }

  // USD risk is checked exactly once by the source/book Hub before either
  // bilateral Pull registration is emitted. Rechecking a mutable latest price
  // after both Account locks commit could close a fully collateralized route
  // solely because the authority ask moved between frames.
  return null;
};

export const isCrossJurisdictionBookAdmissionPending = (error: string | null): boolean =>
  Boolean(error && error.startsWith('CROSS_J_BOOK_ADMISSION_PENDING:'));

export const assertCrossJurisdictionOrderAdmissible = (
  currentEntityState: EntityState,
  route: CrossJurisdictionSwapRoute,
  now: number,
): void => {
  const error = getCrossJurisdictionBookAdmissionError(currentEntityState, route, now);
  if (error) throw new Error(error);
};

/**
 * Hub-internal progress of one cross-j order. Fill progress never enters
 * bilateral Account consensus: the book owner applies it to its admitted route
 * and book row, the source Hub applies it to its route mirror, and the
 * hash-ladder reveal at close settles both legs at `fillRatio`.
 *
 * Amounts are the uint16-quantized claims both Accounts and the on-chain
 * `applyPull` will settle (`floor(total * ratio / 65535)`). The exact executed
 * book amounts are kept only for conservation across book counterparties; the
 * Hub absorbs the sub-step difference in its own inventory.
 */
export interface CrossJurisdictionFillInstruction {
  accountId: string;
  offerId: string;
  orderId: string;
  route: CrossJurisdictionSwapRoute;
  fillSeq: number;
  fillRatio: number;
  cancelRemainder: boolean;
  /** Exact executed book amounts; conservation across counterparties only. */
  executionSourceAmount: bigint;
  executionTargetAmount: bigint;
}

export type CrossMarketOffer = {
  offer: NormalizedOrderbookOffer;
  route: CrossJurisdictionSwapRoute;
  pairId: string;
  side: 0 | 1;
  baseTokenId: number;
  quoteTokenId: number;
  baseAmount: bigint;
  quoteAmount: bigint;
  priceTicks: bigint;
  makerId: string;
};

/**
 * Cross-j has one price-improvement lane: unused source returns to the buyer.
 * Settlement therefore always uses the ask, independent of arrival order.
 * Generic maker-price settlement would pay an unsupported target-side bonus
 * whenever a bid rests first and would make the two bilateral legs diverge.
 */
export const resolveCrossJurisdictionExecutionPriceTicks = (
  first: CrossMarketOffer,
  second: CrossMarketOffer,
): bigint => {
  if (
    first.pairId !== second.pairId ||
    first.baseTokenId !== second.baseTokenId ||
    first.quoteTokenId !== second.quoteTokenId
  ) {
    throw new Error(`CROSS_J_TRADE_PAIR_MISMATCH:${first.pairId}:${second.pairId}`);
  }
  if (first.side === second.side) {
    throw new Error(`CROSS_J_TRADE_SIDE_MISMATCH:${first.side}:${second.side}`);
  }
  const sell = first.side === 1 ? first : second;
  const buy = first.side === 0 ? first : second;
  if (sell.priceTicks <= 0n || buy.priceTicks <= 0n || sell.priceTicks > buy.priceTicks) {
    throw new Error(
      `CROSS_J_TRADE_PRICE_NOT_CROSSED:ask=${sell.priceTicks.toString()}:bid=${buy.priceTicks.toString()}`,
    );
  }
  return sell.priceTicks;
};

export type CrossOrderbookFill = {
  filledLots: bigint;
  weightedCost: bigint;
  cancelRemainder?: boolean;
};

export const getCrossJurisdictionRouteRemainingAmounts = (
  route: CrossJurisdictionSwapRoute,
): {
  sourceTotal: bigint;
  targetTotal: bigint;
  filledSourceAmount: bigint;
  filledTargetAmount: bigint;
  sourceRemaining: bigint;
  targetRemaining: bigint;
  fillRatio: number;
} => {
  const sourceTotal = BigInt(route.source.amount);
  const targetTotal = BigInt(route.target.amount);
  if (sourceTotal <= 0n || targetTotal <= 0n) {
    throw new Error(`CROSS_J_ROUTE_AMOUNT_INVALID: order=${route.orderId}`);
  }
  const { filledSourceAmount, filledTargetAmount, fillRatio } =
    getCrossJurisdictionCommittedFillAmounts(route);
  const consumedSource =
    route.executionSourceAmount !== undefined && route.executionSourceAmount > filledSourceAmount
      ? route.executionSourceAmount
      : filledSourceAmount;
  const consumedTarget =
    route.executionTargetAmount !== undefined && route.executionTargetAmount > filledTargetAmount
      ? route.executionTargetAmount
      : filledTargetAmount;
  if (
    consumedSource < 0n ||
    consumedTarget < 0n ||
    consumedSource > sourceTotal ||
    consumedTarget > targetTotal
  ) {
    throw new Error(
      `CROSS_J_ROUTE_FILL_INVALID: order=${route.orderId} ` +
      `source=${consumedSource.toString()}/${sourceTotal.toString()} ` +
      `target=${consumedTarget.toString()}/${targetTotal.toString()}`,
    );
  }
  return {
    sourceTotal,
    targetTotal,
    filledSourceAmount,
    filledTargetAmount,
    sourceRemaining: sourceTotal - consumedSource,
    targetRemaining: targetTotal - consumedTarget,
    fillRatio,
  };
};

const computeCrossJurisdictionPriceTicks = (
  side: 0 | 1,
  baseTokenId: number,
  quoteTokenId: number,
  baseAmount: bigint,
  quoteAmount: bigint,
): bigint => computePriceTicksForBaseQuote(
  side,
  baseTokenId,
  quoteTokenId,
  baseAmount,
  quoteAmount,
);

export const buildCrossJurisdictionMarketOffer = (
  offer: NormalizedOrderbookOffer,
  hubEntityId: string,
): CrossMarketOffer | null => {
  const route = offer.crossJurisdiction;
  if (!route) return null;
  const bookOwner = normalizeEntityRef(route.bookOwnerEntityId || route.source.counterpartyEntityId || route.hubEntityId);
  if (bookOwner && bookOwner !== normalizeEntityRef(hubEntityId)) return null;
  if (route.status !== 'resting' && route.status !== 'partially_filled') return null;
  const market = deriveCanonicalCrossJurisdictionMarket(route);
  if (!market.sourceKey || !market.targetKey || market.sourceKey === market.targetKey) return null;
  const side: 0 | 1 = market.sourceIsBase ? 1 : 0;
  const remaining = getCrossJurisdictionRouteRemainingAmounts(route);
  const baseTokenId = Number(market.sourceIsBase ? route.source.tokenId : route.target.tokenId);
  const quoteTokenId = Number(market.sourceIsBase ? route.target.tokenId : route.source.tokenId);
  const baseAmount = market.sourceIsBase ? remaining.sourceRemaining : remaining.targetRemaining;
  const quoteAmount = market.sourceIsBase ? remaining.targetRemaining : remaining.sourceRemaining;
  // A uint16 fill rounds each leg separately. Repricing their remainder can
  // move the limit by one tick; the original committed terms own the price.
  const priceTicks = computeCrossJurisdictionPriceTicks(
    side,
    baseTokenId,
    quoteTokenId,
    market.sourceIsBase ? route.source.amount : route.target.amount,
    market.sourceIsBase ? route.target.amount : route.source.amount,
  );
  if (baseAmount <= 0n || quoteAmount <= 0n || priceTicks <= 0n) return null;
  return {
    offer,
    route,
    pairId: market.venueId,
    side,
    baseTokenId,
    quoteTokenId,
    baseAmount,
    quoteAmount,
    priceTicks,
    makerId: offer.makerIsLeft ? offer.fromEntity : offer.toEntity,
  };
};

const currentFillSeq = (route: CrossJurisdictionSwapRoute): number =>
  Math.max(0, Math.floor(Number(route.fillSeq ?? 0) || 0));

/** Executed book amounts of one aggregated fill in route (source/target) terms. */
export const crossJurisdictionExecutionAmounts = (
  meta: CrossMarketOffer,
  fill: CrossOrderbookFill,
): { executionSourceAmount: bigint; executionTargetAmount: bigint } | null => {
  const filledLotsBig = BigInt(fill.filledLots);
  if (filledLotsBig <= 0n || fill.weightedCost <= 0n) return null;
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(meta.side, meta.offer);
  const executionBaseWei = baseAmountFromLotsForDecimals(baseTokenDecimals, filledLotsBig);
  const executionQuoteWei = quoteAmountFromWeightedLotsForDecimals(
    baseTokenDecimals,
    quoteTokenDecimals,
    fill.weightedCost,
  );
  const executionSourceAmount = meta.side === 1 ? executionBaseWei : executionQuoteWei;
  const executionTargetAmount = meta.side === 1 ? executionQuoteWei : executionBaseWei;
  if (executionSourceAmount <= 0n || executionTargetAmount <= 0n) return null;
  return { executionSourceAmount, executionTargetAmount };
};

const computeCrossJurisdictionFillPlan = (
  accountId: string,
  offerId: string,
  namespacedOrderId: string,
  meta: CrossMarketOffer,
  fill: CrossOrderbookFill,
): { stepped: CrossJurisdictionFillInstruction | null; subStep: CrossJurisdictionFillInstruction | null } => {
  const execution = crossJurisdictionExecutionAmounts(meta, fill);
  if (!execution) return { stepped: null, subStep: null };
  const { executionSourceAmount, executionTargetAmount } = execution;

  const {
    sourceTotal,
    targetTotal,
    filledSourceAmount: previousSourceClaimed,
    filledTargetAmount: previousTargetClaimed,
    fillRatio: previousCumulativeRatio,
  } = getCrossJurisdictionCommittedFillAmounts(meta.route);
  // Accumulate exact executed book amounts, NEVER rounded uint16 ladder claims,
  // so two 10% fills and one 20% fill project to the exact same close ratio.
  const previousExecutedSource = meta.route.executionSourceAmount ?? previousSourceClaimed;
  const previousExecutedTarget = meta.route.executionTargetAmount ?? previousTargetClaimed;
  const nextExecutedSource = previousExecutedSource + executionSourceAmount;
  const nextExecutedTarget = previousExecutedTarget + executionTargetAmount;
  if (nextExecutedSource > sourceTotal || nextExecutedTarget > targetTotal) {
    throw haltRuntimeFailure(
      'CROSS_J_EXECUTION_EXCEEDS_ROUTE',
      `CROSS_J_EXECUTION_EXCEEDS_ROUTE:order=${meta.route.orderId}:` +
        `source=${previousExecutedSource}+${executionSourceAmount}/${sourceTotal}:` +
        `target=${previousExecutedTarget}+${executionTargetAmount}/${targetTotal}`,
    );
  }
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(meta.side, meta.offer);
  const isUnmatchableCrossRemainder = (reservedSource: bigint, reservedTarget: bigint): boolean => {
    const sourceRem = sourceTotal > reservedSource ? sourceTotal - reservedSource : 0n;
    const targetRem = targetTotal > reservedTarget ? targetTotal - reservedTarget : 0n;
    const baseRem = meta.side === 1 ? sourceRem : targetRem;
    const quoteRem = meta.side === 1 ? targetRem : sourceRem;
    return crossJurisdictionExecutableQtyLotsForDimensions(
      baseTokenDecimals, quoteTokenDecimals, baseRem, quoteRem, meta.priceTicks,
    ) === 0n;
  };
  const subStepReservedSource = previousSourceClaimed > nextExecutedSource ? previousSourceClaimed : nextExecutedSource;
  const subStepReservedTarget = previousTargetClaimed > nextExecutedTarget ? previousTargetClaimed : nextExecutedTarget;
  const baseInstruction: CrossJurisdictionFillInstruction = {
    accountId,
    offerId,
    orderId: namespacedOrderId,
    route: meta.route,
    fillSeq: currentFillSeq(meta.route) + 1,
    fillRatio: previousCumulativeRatio,
    cancelRemainder: fill.cancelRemainder === true || isUnmatchableCrossRemainder(subStepReservedSource, subStepReservedTarget),
    executionSourceAmount,
    executionTargetAmount,
  };
  // Order progress is the target-side fill as one uint16 ratio: the single
  // representation shared by the cooperative close, the ladder reveal and the
  // on-chain dispute. Both legs claim exactly floor(total * ratio / 65535);
  // the Hub absorbs the sub-step difference to the executed book amounts.
  const fillRatio = exactFillRatioToUint16(deriveExactSwapFillRatio(targetTotal, nextExecutedTarget));
  if (fillRatio <= previousCumulativeRatio) {
    return { stepped: null, subStep: baseInstruction };
  }
  // Both legs must step: a ratio that moves only one floor(total·r/65535)
  // claim is absorbed by the Hub like a sub-step fill.
  const ratioBig = BigInt(fillRatio);
  const max = BigInt(CROSS_J_MAX_FILL_RATIO);
  const project = (total: bigint): bigint => (ratioBig >= max ? total : (total * ratioBig) / max);
  const projectedSource = project(sourceTotal);
  const projectedTarget = project(targetTotal);
  if (projectedSource <= previousSourceClaimed || projectedTarget <= previousTargetClaimed) {
    return { stepped: null, subStep: baseInstruction };
  }
  const steppedReservedSource = projectedSource > nextExecutedSource ? projectedSource : nextExecutedSource;
  const steppedReservedTarget = projectedTarget > nextExecutedTarget ? projectedTarget : nextExecutedTarget;
  return {
    stepped: {
      ...baseInstruction,
      fillRatio,
      cancelRemainder: fill.cancelRemainder === true || (fillRatio < CROSS_J_MAX_FILL_RATIO && isUnmatchableCrossRemainder(steppedReservedSource, steppedReservedTarget)),
    },
    subStep: null,
  };
};

export const buildCrossJurisdictionFillInstruction = (
  accountId: string,
  offerId: string,
  namespacedOrderId: string,
  meta: CrossMarketOffer,
  fill: CrossOrderbookFill,
): CrossJurisdictionFillInstruction | null =>
  computeCrossJurisdictionFillPlan(accountId, offerId, namespacedOrderId, meta, fill).stepped;

/** Matcher helper persisting absorbed sub-step fills alongside stepped instructions. */
export const planCrossJurisdictionFillInstruction = (
  accountId: string,
  offerId: string,
  namespacedOrderId: string,
  meta: CrossMarketOffer,
  fill: CrossOrderbookFill,
): { instruction: CrossJurisdictionFillInstruction | null; subStepAbsorbed: boolean } => {
  const plan = computeCrossJurisdictionFillPlan(accountId, offerId, namespacedOrderId, meta, fill);
  if (plan.stepped) return { instruction: plan.stepped, subStepAbsorbed: false };
  if (plan.subStep) return { instruction: plan.subStep, subStepAbsorbed: true };
  return { instruction: null, subStepAbsorbed: false };
};

/** Terminal cancel of the unfilled remainder at the committed progress. */
export const buildCrossJurisdictionCancelInstruction = (
  accountId: string,
  offerId: string,
  namespacedOrderId: string,
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionFillInstruction => ({
  accountId,
  offerId,
  orderId: namespacedOrderId,
  route,
  fillSeq: currentFillSeq(route),
  fillRatio: getCrossJurisdictionCommittedFillAmounts(route).fillRatio,
  cancelRemainder: true,
  executionSourceAmount: 0n,
  executionTargetAmount: 0n,
});
