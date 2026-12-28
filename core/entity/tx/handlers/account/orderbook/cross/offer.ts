import { halt } from '../../../../processing/failures';

import {
  applyCommand,
  commitBookOverlay,
  forkBookState,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapPairDimensions,
  OrderbookCapacityError,
} from '../../../../../../books/swap';
import { createStructuredLogger, shortOrder } from '../../../../../../support/logger';
import { resolveCrossJurisdictionExecutionPriceTicks } from '../../../../../../extensions/cross-j/orderbook';
import {
  aggregateTradeFills,
  collectTradeEvents,
  rejectEventsForOrder,
} from '../helpers';
import { prepareCrossOrderbookOffer } from './admission';
import { classifyCrossBookMaker } from './book';
import { crossProjectionFailure, getWorkingCrossBook, queueCrossOfferCancellation, requireCrossMarketOffer } from './pass';
import type {
  CrossOrderbookPass,
  PreparedCrossOffer,
} from './types';
import type { CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';

const orderbookCrossLog = createStructuredLogger('orderbook.cross');

// Cross-j price improvement always returns unused source to the buyer, so the
// executed price is the ask even when the resting order is a bid.
const crossExecutionPriceTicks = (
  makerPriceTicks: bigint,
  takerPriceTicks: bigint,
  takerSide: 0 | 1,
): bigint => takerSide === 1 ? takerPriceTicks : makerPriceTicks;

const applySpeculativeCrossCommand = (
  pass: CrossOrderbookPass,
  offer: PreparedCrossOffer,
  bookOverride?: ReturnType<typeof getWorkingCrossBook>,
): ReturnType<typeof applyCommand> | null => {
  const { marketOffer } = offer;
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(marketOffer.side, marketOffer.offer);
  try {
    return applyCommand(
      bookOverride ?? getWorkingCrossBook(pass, marketOffer.pairId, offer.committedBook),
      {
        kind: 0,
        ownerId: marketOffer.makerId,
        orderId: offer.namespacedOrderId,
        side: marketOffer.side,
        tif: offer.rawOffer.timeInForce,
        postOnly: false,
        priceTicks: marketOffer.priceTicks,
        qtyLots: offer.qtyLots,
      },
      {
        suspendedOrderIds: pass.suspendedOrderIds,
        makerDisposition: maker => classifyCrossBookMaker(pass, marketOffer.pairId, maker),
        executionPriceTicksForMatch: crossExecutionPriceTicks,
        executionQtyMultipleAtPrice: priceTicks =>
          getSwapExactQuoteLotMultipleAtPriceForDimensions(baseTokenDecimals, quoteTokenDecimals, priceTicks),
      },
    );
  } catch (error) {
    // A full venue is a lifecycle outcome for this offer (the same-J path
    // cancels as book-full), not a corrupt projection that halts the hub.
    if (error instanceof OrderbookCapacityError) {
      queueCrossOfferCancellation(pass, offer.namespacedOrderId);
      return null;
    }
    throw crossProjectionFailure(
      offer.rawOffer,
      `cross-pair-error:${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

const canonicalCrossTradeEvents = (
  pass: CrossOrderbookPass,
  events: ReturnType<typeof collectTradeEvents>,
): ReturnType<typeof collectTradeEvents> => events.map(event => {
  const maker = requireCrossMarketOffer(pass, event.makerOrderId);
  const taker = requireCrossMarketOffer(pass, event.takerOrderId);
  return {
    ...event,
    price: resolveCrossJurisdictionExecutionPriceTicks(maker, taker),
  };
});

const commitRestingCrossOffer = (
  pass: CrossOrderbookPass,
  offer: PreparedCrossOffer,
  result: ReturnType<typeof applyCommand>,
): void => {
  if (collectTradeEvents(result.events).length > 0) {
    throw halt('ORDERBOOK_CROSS_J_COMMITTED_WRITE_TRADED', ` order=${offer.namespacedOrderId}`);
  }
  // Keep the active Book overlay until the owning Entity frame certifies once.
  // Sealing here would publish a detached Book and bypass the candidate map's
  // dirty-key proof, while later same-tick offers still need this exact overlay.
  pass.bookCache.set(offer.marketOffer.pairId, result.state);
  pass.bookUpdates.push({ pairId: offer.marketOffer.pairId, book: result.state });
};

const aggregateCrossTrades = (
  pass: CrossOrderbookPass,
  trades: ReturnType<typeof collectTradeEvents>,
  takerOrderId: string,
  cancelTakerRemainder: boolean,
): void => {
  for (const event of trades) {
    orderbookCrossLog.debug('trade', {
      maker: shortOrder(event.makerOrderId, 20),
      taker: shortOrder(event.takerOrderId, 20),
      qty: event.qty,
      price: event.price.toString(),
    });
    // A matched route is applied to its admitted book row at the end of this
    // pass; it must not match again against stale remainder meta meanwhile.
    pass.suspendedOrderIds.add(event.makerOrderId);
    pass.suspendedOrderIds.add(event.takerOrderId);
  }
  for (const [orderId, fill] of aggregateTradeFills(trades)) {
    const current = pass.aggregatedFills.get(orderId);
    pass.aggregatedFills.set(orderId, {
      filledLots: (current?.filledLots ?? 0n) + fill.filledLots,
      weightedCost: (current?.weightedCost ?? 0n) + fill.weightedCost,
      cancelRemainder: current?.cancelRemainder || (orderId === takerOrderId && cancelTakerRemainder),
    });
  }
};

const isExpectedLifecycleReject = (reason: string): boolean =>
  reason === 'no fill' ||
  reason === 'FOK cannot fill entirely' ||
  reason === 'BOOK_PAGE_SEQUENCE_EXHAUSTED' ||
  reason === 'STP cancel taker';

/** True when the book refused this offer for a reason of normal trading. Any other refusal stops this Hub. */
const isRefusedByMarket = (
  offer: PreparedCrossOffer,
  { events }: ReturnType<typeof applyCommand>,
  failure: string,
): boolean => {
  const reasons = rejectEventsForOrder(events, offer.namespacedOrderId).map(event => event.reason);
  if (reasons.every(isExpectedLifecycleReject)) return reasons.length > 0;
  throw crossProjectionFailure(offer.rawOffer, `${failure}:${reasons.join(',')}`);
};

/** False when the book of the committed rows cannot hold this offer, which is then cancelled. */
const restCrossOffer = (
  pass: CrossOrderbookPass,
  offer: PreparedCrossOffer,
  result: ReturnType<typeof applyCommand>,
): boolean => {
  const { pairId } = offer.marketOffer;
  if (!pass.speculativeTradePairs.has(pairId)) {
    commitRestingCrossOffer(pass, offer, result);
    return true;
  }
  // A prior trade diverged workingBookCache from bookCache. Commit onto
  // bookCache BEFORE publishing into workingBookCache so a capacity/reject
  // failure never leaves a cancelled order matchable in workingBookCache.
  const committed = applySpeculativeCrossCommand(pass, offer, pass.bookCache.get(pairId) ?? offer.committedBook);
  if (!committed) return false;
  if (isRefusedByMarket(offer, committed, 'cross-committed-reject')) {
    queueCrossOfferCancellation(pass, offer.namespacedOrderId);
    return false;
  }
  commitRestingCrossOffer(pass, offer, { ...committed, state: commitBookOverlay(committed.state) });
  return true;
};

export const processCrossOrderbookOffer = (
  pass: CrossOrderbookPass,
  rawOffer: CrossJurisdictionWorkingOrderbookOffer,
): void => {
  const offer = prepareCrossOrderbookOffer(pass, rawOffer);
  if (!offer) return;
  const result = applySpeculativeCrossCommand(pass, offer);
  if (!result) return;
  const { pairId } = offer.marketOffer;
  const trades = canonicalCrossTradeEvents(pass, collectTradeEvents(result.events));
  const refused = isRefusedByMarket(offer, result, trades.length === 0 ? 'cross-post-only-reject' : 'cross-order-reject');
  if (refused && trades.length === 0) return queueCrossOfferCancellation(pass, offer.namespacedOrderId);
  const working = commitBookOverlay(result.state);
  if (trades.length > 0) pass.speculativeTradePairs.add(pairId);
  else if (!restCrossOffer(pass, offer, { ...result, state: working })) return;
  // Fork before storing in workingBookCache so a later speculative trade on
  // this pair cannot mutate the published bookCache/bookUpdates overlay.
  pass.workingBookCache.set(pairId, forkBookState(working));
  aggregateCrossTrades(pass, trades, offer.namespacedOrderId, rawOffer.timeInForce !== 0 || refused);
};
