import { haltRuntimeFailure } from "../../../../../../protocol/errors/failure-taxonomy";

import {
  crossJurisdictionExecutableQtyLotsForDimensions,
  forkBookState,
  getBookOrder,
  getSwapPairDimensions,
} from '../../../../../../books/swap';
import { getSwapPairPolicyByBaseQuote } from '../../../../../../account/utils';
import { swapKey, type CrossJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { createEmptyPairBook } from '../helpers';
import { getCrossMarketOffer, queueCrossOfferCancellation } from './pass';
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
    throw haltRuntimeFailure("ORDERBOOK_CROSS_J_DUPLICATE_SNAPSHOT_MISMATCH", `ORDERBOOK_CROSS_J_DUPLICATE_SNAPSHOT_MISMATCH: ` +
      `pair=${marketOffer.pairId} order=${prepared.namespacedOrderId} ` +
      `storedOwner=${order.ownerId} canonicalOwner=${marketOffer.makerId} ` +
      `storedQty=${order.qtyLots.toString()} canonicalQty=${qtyLots.toString()} ` +
      `storedPrice=${order.priceTicks.toString()} ` +
      `canonicalPrice=${marketOffer.priceTicks.toString()}`);
  }
  return true;
};

export const prepareCrossOrderbookOffer = (
  pass: CrossOrderbookPass,
  rawOffer: CrossJurisdictionWorkingOrderbookOffer,
): PreparedCrossOffer | null => {
  const accountId = rawOffer.accountId;
  const namespacedOrderId = swapKey(accountId, rawOffer.offerId);
  // A second admission in the same frame: the order has already traded or left in this pass.
  if (pass.suspendedOrderIds.has(namespacedOrderId)) return null;
  const marketOffer = getCrossMarketOffer(pass, rawOffer);
  if (!marketOffer) {
    return pass.rejectInvalidCrossOffer(accountId, rawOffer.offerId, 'invalid-cross-j-route');
  }
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(marketOffer.side, marketOffer.offer);
  const qtyLots = crossJurisdictionExecutableQtyLotsForDimensions(
    baseTokenDecimals,
    quoteTokenDecimals,
    marketOffer.baseAmount,
    marketOffer.quoteAmount,
    marketOffer.priceTicks,
  );
  if (qtyLots <= 0n) {
    // The user's price and size floor to 0 executable lots: nothing can ever
    // fill, so cancel through pull clearing (Rust cancels cross-dust-remainder
    // too) instead of a live projection halt.
    queueCrossOfferCancellation(pass, namespacedOrderId);
    return null;
  }
  pass.crossLiveOfferMeta.set(namespacedOrderId, marketOffer);
  let committedBook = pass.bookCache.get(marketOffer.pairId);
  if (!committedBook) {
    const publishedBook = pass.ext.books.get(marketOffer.pairId);
    committedBook = publishedBook
      ? forkBookState(publishedBook)
      : createEmptyPairBook(
      getSwapPairPolicyByBaseQuote(
        marketOffer.baseTokenId,
        marketOffer.quoteTokenId,
      ).bookBucketWidthTicks,
    );
    pass.bookCache.set(marketOffer.pairId, committedBook);
  }
  const prepared = {
    rawOffer,
    accountId,
    namespacedOrderId,
    marketOffer,
    qtyLots,
    committedBook,
  };
  return validateExistingCrossOrder(prepared) ? null : prepared;
};
