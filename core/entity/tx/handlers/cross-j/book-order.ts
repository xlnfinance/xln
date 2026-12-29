import { halt, refuse } from '../../processing/failures';
import { transitionCrossJurisdictionRouteStatus } from '../../../../extensions/cross-j/index';
import { buildCrossJurisdictionMarketOffer, crossJurisdictionRouteOffer } from '../../../../extensions/cross-j/orderbook';
import { isCrossJurisdictionOpeningRoute } from '../../../../extensions/cross-j/route-shape';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityState } from '../../../types';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import { OrderbookCapacityError } from '../../../../books/swap';
import { BookPageSequenceExhaustedError } from '../../../../books/swap/pages/page';
import { crossMarketOfferLots } from '../account/orderbook/helpers';
import {
  hasCrossJurisdictionBookOrder,
  materializeCrossJurisdictionBookRemainder,
  removeCrossJurisdictionBookOrder,
  resizeCrossJurisdictionBookOrder,
} from '../../../../books/swap/cross-j';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import { addMessage } from '../../../frame-events';
import { normalizeSwapOfferForOrderbook } from '../../../../books/swap/swap-execution';
import type { EntityTxHandler } from '../../apply';
import { buildCrossJurisdictionFillNoticeOutput } from '../../j-events-htlc/cross-j-outputs';

type Remainder = Parameters<typeof materializeCrossJurisdictionBookRemainder>[2];

/** Apply removals and reductions now. Only an absent row needs a new slot. */
const resizeRestingOrder = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  storageChanges: RuntimeOverlayRecord[],
): Remainder | undefined => {
  if (route.status !== 'partially_filled') {
    removeCrossJurisdictionBookOrder(state, route, storageChanges);
    return;
  }
  const market = buildCrossJurisdictionMarketOffer(
    normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId),
    state.entityId,
  );
  if (!market) throw halt('CROSS_J_BOOK_PROGRESS_MARKET_INVALID', ` order=${route.orderId}`);
  const qtyLots = crossMarketOfferLots(market);
  if (qtyLots <= 0n) {
    removeCrossJurisdictionBookOrder(state, route, storageChanges);
    return;
  }
  if (resizeCrossJurisdictionBookOrder(state, route, qtyLots, storageChanges)) return;
  return {
    pairId: market.pairId,
    ownerId: market.makerId,
    side: market.side,
    priceTicks: market.priceTicks,
    qtyLots,
  };
};

/** On a full book a completed maker may free the slot for an earlier taker's remainder. */
export const updateBookOrderForProgress = (
  state: EntityState,
  routes: Iterable<CrossJurisdictionSwapRoute>,
  storageChanges: RuntimeOverlayRecord[],
): ReadonlySet<string> => {
  const cancelled = new Set<string>();
  const pending: Array<{ route: CrossJurisdictionSwapRoute; terms: Remainder }> = [];
  for (const route of routes) {
    const terms = resizeRestingOrder(state, route, storageChanges);
    if (terms) pending.push({ route, terms });
  }
  for (const { route, terms } of pending) {
    try {
      if (!materializeCrossJurisdictionBookRemainder(state, route, terms, storageChanges)) {
        throw halt('CROSS_J_BOOK_PROGRESS_ORDER_MISSING', ` order=${route.orderId}`);
      }
    } catch (error) {
      if (!(error instanceof BookPageSequenceExhaustedError || error instanceof OrderbookCapacityError)) throw error;
      // A committed fill stands even when its remainder can no longer rest.
      transitionCrossJurisdictionRouteStatus(route, 'clear_requested', state.timestamp);
      cancelled.add(route.orderId);
      addMessage(state, `Cross-j remainder cancelled (${error.name}) for ${route.orderId}`);
    }
  }
  return cancelled;
};

/** The source Hub proved both answers to the opening, so the order this Hub registered may trade. */
export const handleAdmitCrossJurisdictionBookOrderEntityTx: EntityTxHandler<'admitCrossJurisdictionBookOrder'> = (newState, { data: { orderId } }) => {
  const route = newState.crossJurisdictionSwaps?.get(orderId);
  if (!route) throw refuse('CROSS_J_BOOK_ORDER_UNKNOWN', orderId);
  if (normalizeEntityRef(newState.entityId) === normalizeEntityRef(route.target.entityId)) {
    const id = findAccountKey(newState, route.target.counterpartyEntityId);
    const account = id && newState.accounts.get(id);
    if (account && (account.status ?? 'active') !== 'active') {
      addMessage(newState, `🌉 Cross-j book admit ${orderId}: target account disputed`);
      return { newState, outputs: [], swapOffersCreated: [] };
    }
  }
  // An order enters the book once: a repeat finds its row, its fills or its end.
  const enters = isCrossJurisdictionOpeningRoute(route) && !hasCrossJurisdictionBookOrder(newState, route);
  addMessage(newState, `🌉 Cross-j book admit ${orderId}${enters ? '' : ': already seen'}`);
  return { newState, outputs: [], swapOffersCreated: enters ? [crossJurisdictionRouteOffer(route)] : [] };
};

/** The order stops trading here for good, even when its admission is still on the way. The answer carries what it traded. */
export const handleRemoveCrossJurisdictionBookOrderEntityTx: EntityTxHandler<'removeCrossJurisdictionBookOrder'> = (newState, { data: { orderId } }, _env, { storageChanges }) => {
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  if (!route) throw refuse('CROSS_J_BOOK_ORDER_UNKNOWN', orderId);
  if (route.status === 'resting' || route.status === 'partially_filled') {
    transitionCrossJurisdictionRouteStatus(route, 'clear_requested', newState.timestamp);
  }
  const removed = removeCrossJurisdictionBookOrder(newState, route, storageChanges);
  addMessage(newState, `🌉 Cross-j book remove ${orderId} ${removed ? 'removed' : 'not-present'}`);
  return { newState, outputs: [buildCrossJurisdictionFillNoticeOutput(route, true)] };
};
