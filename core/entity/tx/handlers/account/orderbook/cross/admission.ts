import { halt } from '../../../../processing/failures';

import { forkBookState, getBookOrder } from '../../../../../../books/swap';
import { getSwapPairPolicyByBaseQuote } from '../../../../../../account/utils';
import { swapKey, type CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { createEmptyPairBook, crossMarketOfferLots, workingBook } from '../helpers';
import { crossProjectionFailure, getCrossMarketOffer, queueCrossOfferCancellation } from './pass';
import type {
  CrossOrderbookPass,
  PreparedCrossOffer,
} from './types';

const validateExistingCrossOrder = (
  prepared: PreparedCrossOffer,
): boolean => {
  const order = getBookOrder(prepared.committedBook, prepared.namespacedOrderId);
  if (!order) return false;
  const { marketOffer, qtyLots } = prepared;
  if (
    order.ownerId !== marketOffer.makerId ||
    order.side !== marketOffer.side ||
    order.priceTicks !== marketOffer.priceTicks ||
    order.qtyLots !== qtyLots
  ) {
    throw halt(
      'ORDERBOOK_CROSS_J_DUPLICATE_SNAPSHOT_MISMATCH',
      ` pair=${marketOffer.pairId} order=${prepared.namespacedOrderId}`
      + ` storedOwner=${order.ownerId} canonicalOwner=${marketOffer.makerId}`
      + ` storedQty=${order.qtyLots} canonicalQty=${qtyLots}`
      + ` storedPrice=${order.priceTicks} canonicalPrice=${marketOffer.priceTicks}`,
    );
  }
  return true;
};

export const prepareCrossOrderbookOffer = (
  pass: CrossOrderbookPass,
  rawOffer: CrossJurisdictionWorkingOrderbookOffer,
): PreparedCrossOffer | null => {
  const namespacedOrderId = swapKey(rawOffer.accountId, rawOffer.offerId);
  // Duplicate admissions are inert. An open remainder can still trade as a maker.
  if (pass.seenOrderIds.has(namespacedOrderId)) return null;
  pass.seenOrderIds.add(namespacedOrderId);
  const marketOffer = getCrossMarketOffer(pass, rawOffer);
  if (!marketOffer) throw crossProjectionFailure(rawOffer, 'invalid-cross-j-route');
  const qtyLots = crossMarketOfferLots(marketOffer);
  if (qtyLots <= 0n) {
    // The user's price and size floor to 0 executable lots: nothing can ever
    // fill, so cancel through pull clearing (Rust cancels cross-dust-remainder
    // too) instead of a live projection halt.
    queueCrossOfferCancellation(pass, namespacedOrderId);
    return null;
  }
  const committedBook = workingBook(pass.bookCache, pass.ext, marketOffer.pairId) ?? forkBookState(createEmptyPairBook(
    getSwapPairPolicyByBaseQuote(marketOffer.baseTokenId, marketOffer.quoteTokenId).bookBucketWidthTicks,
  ));
  pass.bookCache.set(marketOffer.pairId, committedBook);
  const prepared = {
    rawOffer,
    namespacedOrderId,
    marketOffer,
    qtyLots,
    committedBook,
  };
  return validateExistingCrossOrder(prepared) ? null : prepared;
};
