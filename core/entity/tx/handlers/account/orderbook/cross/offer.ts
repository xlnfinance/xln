import {
  applyCommand,
  commitBookOverlay,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapPairDimensions,
  OrderbookCapacityError,
  type BookOrderState,
} from '../../../../../../books/swap';
import type { CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { resolveCrossJurisdictionExecutionPriceTicks } from '../../../../../../extensions/cross-j/orderbook';
import { collectTradeEvents, rejectEventsForOrder } from '../helpers';
import { prepareCrossOrderbookOffer } from './admission';
import { classifyCrossBookMaker } from './book';
import { projectCrossTrades } from './fills';
import { crossProjectionFailure, queueCrossOfferCancellation, requireCrossMarketOffer } from './pass';
import type { CrossOrderbookPass, PreparedCrossOffer } from './types';

const previewCrossOffer = (
  pass: CrossOrderbookPass,
  offer: PreparedCrossOffer,
  staleMakers: Readonly<BookOrderState>[],
): ReturnType<typeof applyCommand> | null => {
  const { marketOffer } = offer;
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(marketOffer.side, marketOffer.offer);
  try {
    return applyCommand(
      offer.committedBook,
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
        makerDisposition: maker => {
          const verdict = classifyCrossBookMaker(pass, marketOffer.pairId, maker);
          if (verdict === 'cancel') staleMakers.push(maker);
          return verdict;
        },
        // Only the buyer gets price improvement, even when a bid rested first.
        executionPriceTicksForMatch: (maker, taker, side) => side === 1 ? taker : maker,
        executionQtyMultipleAtPrice: priceTicks =>
          getSwapExactQuoteLotMultipleAtPriceForDimensions(baseTokenDecimals, quoteTokenDecimals, priceTicks),
      },
    );
  } catch (error) {
    if (error instanceof OrderbookCapacityError) {
      queueCrossOfferCancellation(pass, offer.namespacedOrderId);
      return null;
    }
    throw crossProjectionFailure(offer.rawOffer, `cross-pair-error:${error instanceof Error ? error.message : String(error)}`);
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
  const staleMakers: Readonly<BookOrderState>[] = [];
  const result = previewCrossOffer(pass, offer, staleMakers);
  if (!result) return;
  const { namespacedOrderId, committedBook, marketOffer: { pairId } } = offer;
  const trades = collectTradeEvents(result.events);
  const reasons = rejectEventsForOrder(result.events, namespacedOrderId).map(event => event.reason);
  if (!reasons.every(isExpectedLifecycleReject)) {
    throw crossProjectionFailure(rawOffer, `cross-order-reject:${reasons.join(',')}`);
  }
  if (!trades.length) {
    if (reasons.length) return queueCrossOfferCancellation(pass, namespacedOrderId);
    commitBookOverlay(result.state);
  } else {
    // Only route progress can change a traded row. Discard the matcher's raw
    // lot deltas and counters. Preserve the vacancies it found before admission.
    for (const event of trades) {
      const maker = requireCrossMarketOffer(pass, event.makerOrderId);
      const price = resolveCrossJurisdictionExecutionPriceTicks(maker, offer.marketOffer);
      if (event.price !== price) throw crossProjectionFailure(rawOffer, 'cross-trade-price-mismatch');
    }
    const accepted = projectCrossTrades(pass, offer, trades, staleMakers, rawOffer.timeInForce !== 0 || reasons.length > 0);
    if (!accepted) return queueCrossOfferCancellation(pass, namespacedOrderId);
  }
  pass.bookUpdates.push({ pairId, book: committedBook });
};
