import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";
import { assertCrossJurisdictionRouteTokensKnown, canonicalPeerCrossJurisdictionRoute } from './peer-route';

import { normalizeEntityRef } from '../../account-key';
import {
  deterministicEntityTimestamp,
} from '../../../../books/swap/cross-j/orderbook';
import {
  cloneCrossJurisdictionRoute,
  applyCrossJurisdictionFillProgress,
  getCrossJurisdictionExecutedAmounts,
  transitionCrossJurisdictionRouteStatus,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../../extensions/cross-j/index';
import {
  buildCrossJurisdictionMarketOffer,
  crossJurisdictionBookAdmissionKey,
  crossJurisdictionBookAdmissionKeyFor,
  crossJurisdictionRouteOffer,
  markCrossJurisdictionBookAdmissionClosed,
  openCrossJurisdictionBookAdmission,
} from '../../../../extensions/cross-j/orderbook';
import { crossJNewRouteError, isCrossJSourceClaimDue } from '../../../../extensions/cross-j/deadlines';
import { crossJurisdictionBookOwnerRef } from '../../../../extensions/cross-j/market';
import { isCrossJurisdictionOpeningRoute } from '../../../../extensions/cross-j/route-shape';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { crossJurisdictionExecutableQtyLotsForDimensions, getSwapPairDimensions } from '../../../../books/swap';
import {
  materializeCrossJurisdictionBookRemainder,
  removeCrossJurisdictionBookOrderByRouteId,
  resizeCrossJurisdictionBookOrderByRouteId,
} from '../../../../books/swap/cross-j';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { storeCrossJurisdictionRoute } from './route-lifetime';
import {
  isSameCrossJurisdictionOpening,
  mergeCrossJurisdictionRoute,
} from '../../j-events-htlc/cross-jurisdiction-helpers';
import { normalizeSwapOfferForOrderbook } from '../../../../books/swap/swap-execution';
import type { ApplyEntityTxOptions } from '../../apply';
import {
  buildCrossJurisdictionEntityOutput,
  crossJurisdictionRouteSignerHint,
} from '../../j-events-htlc/cross-j-outputs';
import type { CrossJurisdictionFillProgressData } from '../../../../extensions/cross-j/fill-notice';

const stateForEntityTx = (entityState: EntityState, options?: ApplyEntityTxOptions): EntityState =>
  prepareEntityTxState(entityState, options?.mutableFrameState);

const isSameCommittedBookProgress = (
  route: ReturnType<typeof withCanonicalCrossJurisdictionRouteHash>,
  data: CrossJurisdictionFillProgressData,
): boolean => {
  const executed = getCrossJurisdictionExecutedAmounts(route);
  return (route.fillSeq ?? 0) === data.fillSeq
    && executed.source === data.cumulativeExecutionSourceAmount
    && executed.target === data.cumulativeExecutionTargetAmount;
};

const updateBookOrderForProgress = (
  state: EntityState,
  route: ReturnType<typeof withCanonicalCrossJurisdictionRouteHash>,
  storageChanges: RuntimeOverlayRecord[],
): void => {
  if (route.status === 'partially_filled') {
    const market = buildCrossJurisdictionMarketOffer(
      normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId),
      state.entityId,
    );
    if (!market) throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_MARKET_INVALID", `CROSS_J_BOOK_PROGRESS_MARKET_INVALID: order=${route.orderId}`);
    const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(market.side, market.offer);
    const qtyLots = crossJurisdictionExecutableQtyLotsForDimensions(
      baseTokenDecimals,
      quoteTokenDecimals,
      market.baseAmount,
      market.quoteAmount,
      market.priceTicks,
    );
    if (resizeCrossJurisdictionBookOrderByRouteId(
      state,
      route.source.entityId,
      route.orderId,
      qtyLots,
      storageChanges,
    )) return;
    const materialized = materializeCrossJurisdictionBookRemainder(state, {
      pairId: market.pairId,
      sourceEntityId: route.source.entityId,
      orderId: route.orderId,
      ownerId: market.makerId,
      side: market.side,
      priceTicks: market.priceTicks,
      qtyLots,
    }, storageChanges);
    if (!materialized) throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_ORDER_MISSING", `CROSS_J_BOOK_PROGRESS_ORDER_MISSING: order=${route.orderId}`);
    return;
  }
  // The matcher already consumed a fully filled row; a terminal progress only
  // has to remove whatever remainder is still resting.
  removeCrossJurisdictionBookOrderByRouteId(
    state,
    route.source.entityId,
    route.orderId,
    storageChanges,
  );
};

export const handleAdmitCrossJurisdictionBookOrderEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTx & { type: 'admitCrossJurisdictionBookOrder' },
  options?: ApplyEntityTxOptions,
) => {
  const newState = stateForEntityTx(entityState, options);
  // The source hub sends this admit over the cross-J lane: every refusal of its
  // route is a typed reject of that runtimeOutput, never a book-owner halt.
  const route = canonicalPeerCrossJurisdictionRoute(entityTx.data.route, 'CROSS_J_BOOK_ADMIT_ROUTE_INVALID');
  // The route hash does not cover traded amounts, so the book takes them from its own fills only.
  if (!isCrossJurisdictionOpeningRoute(route)) {
    throw rejectFailure('CROSS_J_BOOK_ADMIT_ROUTE_INVALID', `CROSS_J_BOOK_ADMIT_ROUTE_INVALID: order=${route.orderId} not an opening route`);
  }
  assertCrossJurisdictionRouteTokensKnown(route);
  const now = deterministicEntityTimestamp(newState, env);
  const bookOwner = crossJurisdictionBookOwnerRef(route);
  if (bookOwner !== normalizeEntityRef(newState.entityId)) {
    throw rejectFailure('CROSS_J_BOOK_ADMIT_WRONG_OWNER', `CROSS_J_BOOK_ADMIT_WRONG_OWNER: order=${route.orderId} owner=${bookOwner} current=${newState.entityId}`);
  }
  const admissionKey = crossJurisdictionBookAdmissionKey(route);
  const admitted = newState.crossJurisdictionBookAdmissions?.get(admissionKey);
  const stored = newState.crossJurisdictionSwaps?.get(route.orderId);
  if ([admitted?.route, stored].some(held => held && !isSameCrossJurisdictionOpening(held, route))) {
    throw rejectFailure('CROSS_J_BOOK_ADMIT_ROUTE_INVALID', `CROSS_J_BOOK_ADMIT_ROUTE_INVALID: order=${route.orderId} names another opening`);
  }
  if (admitted) {
    addMessage(newState, `🌉 Cross-j book admit ${route.orderId}: duplicate ${admitted.status}`);
    return { newState, outputs: [], swapOffersCreated: [] };
  }
  const isOver = isCrossJSourceClaimDue(route, now)
    || (stored ? !isCrossJurisdictionOpeningRoute(stored) : crossJNewRouteError(route, now) !== null);
  if (!route.sourcePull || !route.targetPull || isOver) {
    throw rejectFailure('CROSS_J_BOOK_ADMIT_REJECTED', `CROSS_J_BOOK_ADMIT_REJECTED: order=${route.orderId}`);
  }
  // What this Entity already knows of the order stays: the message can only repeat it.
  if (!stored) storeCrossJurisdictionRoute(newState, cloneCrossJurisdictionRoute(route));
  const admission = openCrossJurisdictionBookAdmission(newState, route, now);
  addMessage(newState, `🌉 Cross-j book admit ${route.orderId}${entityTx.data.reason ? `: ${entityTx.data.reason}` : ''}`);
  return { newState, outputs: [], swapOffersCreated: [crossJurisdictionRouteOffer(admission.route)] };
};

/**
 * Book-owner projection of Hub-internal fill progress. Applied in the same
 * Entity frame that matched (or cancelled) the order; never an Account tx.
 */
export const applyCrossJurisdictionBookFillToState = (
  env: EntityRuntimeContext,
  newState: EntityState,
  sourceEntityId: string,
  data: CrossJurisdictionFillProgressData,
  storageChanges: RuntimeOverlayRecord[] = [],
): boolean => {
  const now = deterministicEntityTimestamp(newState, env);
  const admissionKey = crossJurisdictionBookAdmissionKeyFor(sourceEntityId, data.orderId);
  const admissions = newState.crossJurisdictionBookAdmissions;
  const admission = admissions
    ? getEntityCollectionValueForWrite(admissions, admissionKey)
    : undefined;
  if (!admission) {
    throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_ADMISSION_MISSING", `CROSS_J_BOOK_PROGRESS_ADMISSION_MISSING: order=${data.orderId} source=${sourceEntityId}`);
  }
  // The book owner already closed this order (terminal fill or an earlier
  // cancel); a repeated cancel request has nothing left to decide.
  if (admission.status === 'closed' && data.cancelRemainder) return false;
  if (admission.status !== 'admitted' && admission.status !== 'resolving') {
    throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_ADMISSION_NOT_ADMITTED", `CROSS_J_BOOK_PROGRESS_ADMISSION_NOT_ADMITTED: order=${data.orderId} status=${admission.status}`);
  }

  const route = withCanonicalCrossJurisdictionRouteHash(admission.route);
  const bookOwner = crossJurisdictionBookOwnerRef(route);
  if (bookOwner !== normalizeEntityRef(newState.entityId)) {
    throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_WRONG_OWNER", `CROSS_J_BOOK_PROGRESS_WRONG_OWNER: order=${route.orderId} owner=${bookOwner} current=${newState.entityId}`);
  }
  if (isSameCommittedBookProgress(route, data)) {
    admission.updatedAt = now;
    if (data.cancelRemainder) {
      markCrossJurisdictionBookAdmissionClosed(newState, route.source.entityId, route.orderId, now);
      // A remote book owner keeps its informational mirror coherent.
      const mirrors = newState.crossJurisdictionSwaps;
      const mirror = mirrors?.get(route.orderId);
      if (
        mirrors && mirror &&
        normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(newState.entityId) &&
        (mirror.status === 'resting' || mirror.status === 'partially_filled')
      ) {
        mirrors.set(route.orderId, {
          ...mirror,
          status: 'clear_requested',
          updatedAt: now,
        });
      }
    }
    return false;
  }

  const nextRoute = applyCrossJurisdictionFillProgress(route, data, now);
  if (!nextRoute) {
    throw haltRuntimeFailure('CROSS_J_BOOK_PROGRESS_INVALID', `CROSS_J_BOOK_PROGRESS_INVALID:${route.orderId}:seq=${data.fillSeq}:` +
      `${data.cumulativeExecutionSourceAmount}:${data.cumulativeExecutionTargetAmount}`);
  }
  if (data.cancelRemainder) transitionCrossJurisdictionRouteStatus(nextRoute, 'clear_requested', now);

  admission.route = nextRoute;
  admission.updatedAt = now;
  // The source Hub owns its route mirror and applies the same progress right
  // after this (locally or from the fill notice); only a remote book owner
  // keeps its mirror coherent here for recovery and the UI.
  const mirrorRoutes = newState.crossJurisdictionSwaps;
  const mirrorRoute = mirrorRoutes?.get(route.orderId);
  if (mirrorRoutes && mirrorRoute && normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(newState.entityId)) {
    mirrorRoutes.set(route.orderId, mergeCrossJurisdictionRoute(mirrorRoute, nextRoute));
  }

  updateBookOrderForProgress(newState, nextRoute, storageChanges);
  if (nextRoute.status !== 'partially_filled') {
    markCrossJurisdictionBookAdmissionClosed(
      newState,
      nextRoute.source.entityId,
      nextRoute.orderId,
      now,
    );
  }
  return true;
};

const buildCrossJurisdictionBookRemovalAckOutput = (
  route: CrossJurisdictionSwapRoute,
  sourceAccountId: string,
  removedAt: number,
  reason: string,
) => {
  const sourceHubEntityId = normalizeEntityRef(route.source.counterpartyEntityId);
  const signerId = crossJurisdictionRouteSignerHint(route, sourceHubEntityId);
  if (!signerId) {
    throw haltRuntimeFailure("CROSS_J_BOOK_REMOVAL_ACK_SIGNER_MISSING", `CROSS_J_BOOK_REMOVAL_ACK_SIGNER_MISSING:order=${route.orderId}:target=${sourceHubEntityId}`);
  }
  return buildCrossJurisdictionEntityOutput(sourceHubEntityId, signerId, [{
    type: 'crossJurisdictionBookOrderRemoved',
    data: {
      orderId: route.orderId,
      sourceEntityId: route.source.entityId,
      sourceAccountId,
      route,
      removedAt,
      reason,
    },
  }]);
};

export const handleRemoveCrossJurisdictionBookOrderEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTx & { type: 'removeCrossJurisdictionBookOrder' },
  options?: ApplyEntityTxOptions,
) => {
  const newState = stateForEntityTx(entityState, options);
  const now = deterministicEntityTimestamp(newState, env);
  // Same fences as Rust `apply_remove_book_order`. The sender names the order;
  // this book answers from its own route only, and each refusal is typed.
  const { orderId, sourceEntityId, sourceAccountId, reason } = entityTx.data;
  if (!entityTx.data.route) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ROUTE_MISSING', `CROSS_J_BOOK_REMOVAL_ROUTE_MISSING:${orderId}`);
  }
  const route = canonicalPeerCrossJurisdictionRoute(entityTx.data.route, 'CROSS_J_BOOK_REMOVAL_ROUTE_MISMATCH');
  const stored = newState.crossJurisdictionSwaps?.get(orderId);
  const local = normalizeEntityRef(newState.entityId);
  if (
    !stored ||
    !isSameCrossJurisdictionOpening(stored, route) ||
    normalizeEntityRef(stored.source.entityId) !== normalizeEntityRef(sourceEntityId) ||
    crossJurisdictionBookOwnerRef(stored) !== local ||
    // Only another Entity waits for the confirmation.
    (sourceAccountId && normalizeEntityRef(stored.source.counterpartyEntityId) === local)
  ) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ROUTE_MISMATCH', `CROSS_J_BOOK_REMOVAL_ROUTE_MISMATCH:${orderId}`);
  }
  const removed = removeCrossJurisdictionBookOrderByRouteId(
    newState,
    sourceEntityId,
    orderId,
    options?.storageChanges ?? [],
  );
  // ACK with this book's own progress: the requester's copy may be stale.
  const outputs = sourceAccountId
    ? [buildCrossJurisdictionBookRemovalAckOutput(stored, sourceAccountId, now, reason || 'cancel_request')]
    : [];
  // A removed order is over here for good, even when its admission is still on the way.
  if (!newState.crossJurisdictionBookAdmissions?.has(crossJurisdictionBookAdmissionKey(stored))) {
    openCrossJurisdictionBookAdmission(newState, stored, now);
  }
  markCrossJurisdictionBookAdmissionClosed(
    newState,
    sourceEntityId,
    orderId,
    now,
  );
  addMessage(
    newState,
    `🌉 Cross-j book remove ${orderId}${reason ? `: ${reason}` : ''} ` +
      `${removed ? 'removed' : 'not-present'}`,
  );
  return { newState, outputs };
};
