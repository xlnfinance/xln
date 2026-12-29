import { haltRuntimeFailure } from "../../../../../../protocol/errors/failure-taxonomy";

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
  aggregateCrossTradeFills,
  collectTradeEvents,
  rejectEventsForOrder,
} from '../helpers';
import { prepareCrossOrderbookOffer } from './admission';
import { classifyCrossBookMaker, removeCrossBookOrderAfterFill } from './book';
import { getWorkingCrossBook, queueCrossOfferCancellation, requireCrossMarketOffer } from './pass';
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

const crossExecutionQtyMultiple = (
  offer: PreparedCrossOffer,
  priceTicks: bigint,
): bigint => {
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(offer.marketOffer.side, offer.marketOffer.offer);
  return getSwapExactQuoteLotMultipleAtPriceForDimensions(
    baseTokenDecimals,
    quoteTokenDecimals,
    priceTicks,
  );
};

const applySpeculativeCrossCommand = (
  pass: CrossOrderbookPass,
  offer: PreparedCrossOffer,
  removedMakers: Set<string>,
  bookOverride?: ReturnType<typeof getWorkingCrossBook>,
): ReturnType<typeof applyCommand> | null => {
  try {
    return applyCommand(
      bookOverride ?? getWorkingCrossBook(pass, offer.marketOffer.pairId, offer.committedBook),
      {
        kind: 0,
        ownerId: offer.marketOffer.makerId,
        orderId: offer.namespacedOrderId,
        side: offer.marketOffer.side,
        tif: offer.rawOffer.timeInForce,
        postOnly: false,
        priceTicks: offer.marketOffer.priceTicks,
        qtyLots: offer.qtyLots,
      },
      {
        suspendedOrderIds: pass.suspendedOrderIds,
        makerDisposition: maker => {
          const disposition = classifyCrossBookMaker(pass, offer.marketOffer.pairId, maker);
          if (disposition === 'cancel') removedMakers.add(maker.orderId);
          return disposition;
        },
        executionPriceTicksForMatch: crossExecutionPriceTicks,
        executionQtyMultipleAtPrice: (priceTicks) => crossExecutionQtyMultiple(offer, priceTicks),
      },
    );
  } catch (error) {
    // A full venue is a lifecycle outcome for this offer (the same-J path
    // cancels as book-full), not a corrupt projection that halts the hub.
    if (error instanceof OrderbookCapacityError) {
      queueCrossOfferCancellation(pass, offer.namespacedOrderId);
      return null;
    }
    return pass.rejectInvalidCrossOffer(
      offer.accountId,
      offer.rawOffer.offerId,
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
    throw haltRuntimeFailure("ORDERBOOK_CROSS_J_COMMITTED_WRITE_TRADED", `ORDERBOOK_CROSS_J_COMMITTED_WRITE_TRADED: order=${offer.namespacedOrderId}`);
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
  for (const [orderId, fill] of aggregateCrossTradeFills(trades)) {
    const current = pass.aggregatedFills.get(orderId);
    if (current) {
      current.filledLots += fill.filledLots;
      current.weightedCost += fill.weightedCost;
      if (orderId === takerOrderId && cancelTakerRemainder) current.cancelRemainder = true;
    } else {
      pass.aggregatedFills.set(orderId, {
        filledLots: fill.filledLots,
        weightedCost: fill.weightedCost,
        cancelRemainder: orderId === takerOrderId && cancelTakerRemainder,
      });
    }
  }
};

const isExpectedLifecycleReject = (reason: string): boolean =>
  reason === 'no fill' ||
  reason === 'FOK cannot fill entirely' ||
  reason === 'BOOK_PAGE_SEQUENCE_EXHAUSTED' ||
  reason === 'STP cancel taker';

export const processCrossOrderbookOffer = (
  pass: CrossOrderbookPass,
  rawOffer: CrossJurisdictionWorkingOrderbookOffer,
): void => {
  const offer = prepareCrossOrderbookOffer(pass, rawOffer);
  if (!offer) return;
  const removedMakers = new Set<string>();
  const result = applySpeculativeCrossCommand(pass, offer, removedMakers);
  if (!result) return;
  const rejects = rejectEventsForOrder(result.events, offer.namespacedOrderId);
  const trades = canonicalCrossTradeEvents(pass, collectTradeEvents(result.events));
  const expectedLifecycleReject = rejects.length > 0 && rejects.every(event =>
    isExpectedLifecycleReject(event.reason));
  if (rejects.length > 0 && trades.length === 0) {
    if (expectedLifecycleReject) {
      queueCrossOfferCancellation(pass, offer.namespacedOrderId);
      return;
    }
    return pass.rejectInvalidCrossOffer(
      offer.accountId,
      rawOffer.offerId,
      `cross-post-only-reject:${rejects.map(event => event.reason).join(',')}`,
    );
  }
  if (rejects.length > 0 && !expectedLifecycleReject) {
    return pass.rejectInvalidCrossOffer(
      offer.accountId,
      rawOffer.offerId,
      `cross-order-reject:${rejects.map(event => event.reason).join(',')}`,
    );
  }
  const working = commitBookOverlay(result.state);
  if (trades.length === 0) {
    if (!pass.speculativeTradePairs.has(offer.marketOffer.pairId)) {
      commitRestingCrossOffer(pass, offer, { ...result, state: working });
      // Fork before storing in workingBookCache so a later speculative trade on
      // this pair cannot mutate the published bookCache/bookUpdates overlay.
      pass.workingBookCache.set(offer.marketOffer.pairId, forkBookState(working));
    } else {
      // A prior trade diverged workingBookCache from bookCache. Commit onto
      // bookCache BEFORE publishing into workingBookCache so a capacity/reject
      // failure never leaves a cancelled order matchable in workingBookCache.
      const committedBook = pass.bookCache.get(offer.marketOffer.pairId) ?? offer.committedBook;
      const committedResult = applySpeculativeCrossCommand(pass, offer, removedMakers, committedBook);
      if (!committedResult) return;
      const committedRejects = rejectEventsForOrder(committedResult.events, offer.namespacedOrderId);
      if (committedRejects.length > 0) {
        if (committedRejects.every(event => isExpectedLifecycleReject(event.reason))) {
          queueCrossOfferCancellation(pass, offer.namespacedOrderId);
          return;
        }
        return pass.rejectInvalidCrossOffer(
          offer.accountId,
          rawOffer.offerId,
          `cross-committed-reject:${committedRejects.map(event => event.reason).join(',')}`,
        );
      }
      commitRestingCrossOffer(pass, offer, {
        ...committedResult,
        state: commitBookOverlay(committedResult.state),
      });
      pass.workingBookCache.set(offer.marketOffer.pairId, forkBookState(working));
    }
  } else {
    pass.workingBookCache.set(offer.marketOffer.pairId, forkBookState(working));
    pass.speculativeTradePairs.add(offer.marketOffer.pairId);
    // The trades reach the published book only as fills, and a maker that may not trade any more has none. It leaves
    // here, or the remainder of this offer finds a full book although the match had freed the place.
    for (const orderId of removedMakers) {
      removeCrossBookOrderAfterFill(pass, offer.marketOffer.pairId, orderId, 'maker-not-working');
    }
  }
  aggregateCrossTrades(
    pass,
    trades,
    offer.namespacedOrderId,
    rawOffer.timeInForce !== 0 || expectedLifecycleReject,
  );
};
