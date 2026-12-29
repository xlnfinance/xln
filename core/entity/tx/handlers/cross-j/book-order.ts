import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";
import { transitionCrossJurisdictionRouteStatus } from '../../../../extensions/cross-j/index';
import { buildCrossJurisdictionMarketOffer, crossJurisdictionRouteOffer } from '../../../../extensions/cross-j/orderbook';
import { isCrossJurisdictionOpeningRoute } from '../../../../extensions/cross-j/route-shape';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import {
  crossJurisdictionExecutableQtyLotsForDimensions,
  getSwapPairDimensions,
  OrderbookCapacityError,
} from '../../../../books/swap';
import { BookPageSequenceExhaustedError } from '../../../../books/swap/pages/page';
import {
  hasCrossJurisdictionBookOrder,
  materializeCrossJurisdictionBookRemainder,
  removeCrossJurisdictionBookOrder,
  resizeCrossJurisdictionBookOrder,
} from '../../../../books/swap/cross-j';
import { normalizeEntityRef, findAccountKey } from '../../account-key';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { normalizeSwapOfferForOrderbook } from '../../../../books/swap/swap-execution';
import type { ApplyEntityTxOptions } from '../../apply';
import type { SwapOfferEvent } from '../account';
import { buildCrossJurisdictionFillNoticeOutput } from '../../j-events-htlc/cross-j-outputs';

/** Update a book row for removals or reductions without inserting a new remainder yet. Returns `true` when materialization is needed after removals free slots. */
export const updateBookOrderRemovalsAndReductions = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
  if (route.status !== 'partially_filled') {
    removeCrossJurisdictionBookOrder(state, route, storageChanges);
    return false;
  }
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
  if (qtyLots <= 0n) {
    removeCrossJurisdictionBookOrder(state, route, storageChanges);
    return false;
  }
  if (resizeCrossJurisdictionBookOrder(state, route, qtyLots, storageChanges)) return false;
  return true;
};

/**
 * Materialize a resting remainder after all removals and reductions in the pass have freed capacity.
 * Returns `true` when materialized (or `qtyLots <= 0n`), and `false` when book capacity or page
 * sequence exhaustion prevents resting the remainder (after transitioning the route to `clear_requested`).
 */
export const materializePendingBookOrderRemainder = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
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
  if (qtyLots <= 0n) return true;
  let materialized: boolean;
  try {
    materialized = materializeCrossJurisdictionBookRemainder(state, route, {
      pairId: market.pairId,
      ownerId: market.makerId,
      side: market.side,
      priceTicks: market.priceTicks,
      qtyLots,
    }, storageChanges);
  } catch (error) {
    if (error instanceof BookPageSequenceExhaustedError || error instanceof OrderbookCapacityError) {
      if (route.status === 'resting' || route.status === 'partially_filled') {
        transitionCrossJurisdictionRouteStatus(route, 'clear_requested', state.timestamp);
      }
      addMessage(state, `⚠️ Cross-j remainder cancelled (${error.name}) for ${route.orderId}`);
      return false;
    }
    throw error;
  }
  if (!materialized) throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_ORDER_MISSING", `CROSS_J_BOOK_PROGRESS_ORDER_MISSING: order=${route.orderId}`);
  return true;
};

/** The book row rests at the route's own remainder, or leaves with the order. */
export const updateBookOrderForProgress = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  storageChanges: RuntimeOverlayRecord[],
): void => {
  if (updateBookOrderRemovalsAndReductions(state, route, storageChanges)) {
    materializePendingBookOrderRemainder(state, route, storageChanges);
  }
};

/** The source Hub proved both answers to the opening, so the order this Hub registered may trade. */
export const handleAdmitCrossJurisdictionBookOrderEntityTx = (
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'admitCrossJurisdictionBookOrder' }>,
  options?: ApplyEntityTxOptions,
): { newState: EntityState; outputs: EntityInput[]; swapOffersCreated: SwapOfferEvent[] } => {
  const { orderId } = entityTx.data;
  const newState = prepareEntityTxState(entityState, options?.mutableFrameState);
  const route = newState.crossJurisdictionSwaps?.get(orderId);
  if (!route) throw rejectFailure('CROSS_J_BOOK_ORDER_UNKNOWN', `CROSS_J_BOOK_ORDER_UNKNOWN:${orderId}`);
  // Refuse admitting into the book on Target Hub if the bilateral Target Account is already disputing/disputed.
  const isTargetHub = normalizeEntityRef(newState.entityId) === normalizeEntityRef(route.target.entityId);
  const targetAccountId = isTargetHub ? findAccountKey(newState, route.target.counterpartyEntityId) : undefined;
  const targetAccount = targetAccountId ? newState.accounts.get(targetAccountId) : undefined;
  const targetActive = !targetAccount || (targetAccount.status ?? 'active') === 'active';
  // An order enters the book once: a repeat finds its row, its fills or its end.
  const enters = targetActive && isCrossJurisdictionOpeningRoute(route) && !hasCrossJurisdictionBookOrder(newState, route);
  const skipReason = !targetActive ? ': target account disputed' : ': already seen';
  addMessage(newState, `🌉 Cross-j book admit ${orderId}${enters ? '' : skipReason}`);
  return { newState, outputs: [], swapOffersCreated: enters ? [crossJurisdictionRouteOffer(route)] : [] };
};

/** The order stops trading here for good, even when its admission is still on the way. The answer carries what it traded. */
export const handleRemoveCrossJurisdictionBookOrderEntityTx = (
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'removeCrossJurisdictionBookOrder' }>,
  options?: ApplyEntityTxOptions,
): { newState: EntityState; outputs: EntityInput[] } => {
  const { orderId } = entityTx.data;
  const newState = prepareEntityTxState(entityState, options?.mutableFrameState);
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  if (!route) throw rejectFailure('CROSS_J_BOOK_ORDER_UNKNOWN', `CROSS_J_BOOK_ORDER_UNKNOWN:${orderId}`);
  if (route.status === 'resting' || route.status === 'partially_filled') {
    transitionCrossJurisdictionRouteStatus(route, 'clear_requested', newState.timestamp);
  }
  const removed = removeCrossJurisdictionBookOrder(newState, route, options?.storageChanges ?? []);
  addMessage(newState, `🌉 Cross-j book remove ${orderId} ${removed ? 'removed' : 'not-present'}`);
  return { newState, outputs: [buildCrossJurisdictionFillNoticeOutput(route, true)] };
};
