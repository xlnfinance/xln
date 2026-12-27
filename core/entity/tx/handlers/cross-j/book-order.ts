import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";
import { transitionCrossJurisdictionRouteStatus } from '../../../../extensions/cross-j/index';
import { buildCrossJurisdictionMarketOffer, crossJurisdictionRouteOffer } from '../../../../extensions/cross-j/orderbook';
import { isCrossJurisdictionOpeningRoute } from '../../../../extensions/cross-j/route-shape';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { crossJurisdictionExecutableQtyLotsForDimensions, getSwapPairDimensions } from '../../../../books/swap';
import {
  hasCrossJurisdictionBookOrder,
  materializeCrossJurisdictionBookRemainder,
  removeCrossJurisdictionBookOrder,
  resizeCrossJurisdictionBookOrder,
} from '../../../../books/swap/cross-j';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { normalizeSwapOfferForOrderbook } from '../../../../books/swap/swap-execution';
import type { ApplyEntityTxOptions } from '../../apply';
import type { SwapOfferEvent } from '../account';
import { buildCrossJurisdictionFillNoticeOutput } from '../../j-events-htlc/cross-j-outputs';

/** The book row rests at the route's own remainder, or leaves with the order. */
export const updateBookOrderForProgress = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  storageChanges: RuntimeOverlayRecord[],
): void => {
  if (route.status !== 'partially_filled') {
    removeCrossJurisdictionBookOrder(state, route, storageChanges);
    return;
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
    return;
  }
  if (resizeCrossJurisdictionBookOrder(state, route, qtyLots, storageChanges)) return;
  const materialized = materializeCrossJurisdictionBookRemainder(state, route, {
    pairId: market.pairId,
    ownerId: market.makerId,
    side: market.side,
    priceTicks: market.priceTicks,
    qtyLots,
  }, storageChanges);
  if (!materialized) throw haltRuntimeFailure("CROSS_J_BOOK_PROGRESS_ORDER_MISSING", `CROSS_J_BOOK_PROGRESS_ORDER_MISSING: order=${route.orderId}`);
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
  // An order enters the book once: a repeat finds its row, its fills or its end.
  const enters = isCrossJurisdictionOpeningRoute(route) && !hasCrossJurisdictionBookOrder(newState, route);
  addMessage(newState, `🌉 Cross-j book admit ${orderId}${enters ? '' : ': already seen'}`);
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
