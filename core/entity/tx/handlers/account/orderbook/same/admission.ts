import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';

import {
  equalSwapPairDimensions,
  forkBookState,
  getBestAsk,
  getBestBid,
  getBookOrder,
} from '../../../../../../books/swap';
import { createStructuredLogger, shortId, shortOrder } from '../../../../../../support/logger';
import type { SameJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { createEmptyPairBook, deriveSameOrderbookMaterialization, evaluateSameOrderbookPriceBand } from '../helpers';
import { hasQueuedSwapResolveForEntityState } from '../queue';
import {
  cancelSameOffer,
  classifySameBookMaker,
  remainingSameAccountHeadroom,
  sweepSamePairOutOfBandOffers,
  type SameOrderbookPass,
} from './pass';
import type { MaterializedSameOffer, PreparedSameOffer } from './offer-types';

const orderbookSameLog = createStructuredLogger('orderbook.same');

export const materializeSameOffer = (
  pass: SameOrderbookPass,
  offer: SameJurisdictionWorkingOrderbookOffer,
): MaterializedSameOffer | null => {
  const accountId = offer.accountId;
  if (hasQueuedSwapResolveForEntityState(pass.hubState, pass.queuedSwapResolutions, accountId, offer.offerId)) {
    return null;
  }
  if (pass.hubState.accounts.has(accountId) && remainingSameAccountHeadroom(pass, accountId) <= 0) {
    return null;
  }
  orderbookSameLog.debug('offer.process', {
    offer: shortOrder(offer.offerId),
    account: shortId(accountId, 8),
  });
  // IDs are local to the committed J registry. A peer cannot substitute global
  // ETH18 for native slot2 WTRX6 and poison the first shared pair dimensions.
  if (
    pass.tokenDecimals.get(offer.giveTokenId) !== offer.giveTokenDecimals ||
    pass.tokenDecimals.get(offer.wantTokenId) !== offer.wantTokenDecimals
  ) {
    cancelSameOffer(pass, offer, 'token-decimals-mismatch');
    return null;
  }
  const materialized = deriveSameOrderbookMaterialization(offer, pass.minTradeSize, pass.anchoredTokenIds);
  if (materialized.kind === 'reject') {
    orderbookSameLog.debug('offer.reject_materialization', {
      offer: shortOrder(offer.offerId, 8),
      account: shortId(accountId, 8),
      reason: materialized.reason,
      message: materialized.message,
    });
    cancelSameOffer(pass, offer, materialized.reason, `materialization-${materialized.reason}`);
    return null;
  }
  const order = materialized.order;
  const committedDimensions = pass.ext.pairDimensions.get(order.pairId);
  if (committedDimensions && !equalSwapPairDimensions(committedDimensions, order)) {
    orderbookSameLog.debug('offer.reject_pair_decimals', {
      offer: shortOrder(offer.offerId, 8),
      account: shortId(accountId, 8),
    });
    cancelSameOffer(pass, offer, 'pair-decimals-mismatch');
    return null;
  }
  return {
    offer,
    accountId,
    bookKey: order.pairId,
    baseTokenDecimals: order.baseTokenDecimals,
    quoteTokenDecimals: order.quoteTokenDecimals,
    side: order.side,
    priceTicks: order.priceTicks,
    qtyLots: order.qtyLots,
    makerId: order.makerId,
    namespacedOrderId: order.namespacedOrderId,
    pairPolicy: order.pairPolicy,
    hasExplicitPairPolicy: order.hasExplicitPairPolicy,
    bucketWidthTicks: order.bucketWidthTicks,
  };
};

/** Working book for the pair, swept of out-of-band rows once per pass. */
export const openSweptSameBook = (
  pass: SameOrderbookPass,
  offer: Pick<MaterializedSameOffer, 'bookKey' | 'bucketWidthTicks' | 'pairPolicy' | 'hasExplicitPairPolicy'>,
): Pick<PreparedSameOffer, 'book' | 'bestBid' | 'bestAsk'> => {
  let book = pass.bookCache.get(offer.bookKey);
  if (!book) {
    const committed = pass.ext.books.get(offer.bookKey);
    book = committed ? forkBookState(committed) : undefined;
    if (book) pass.bookCache.set(offer.bookKey, book);
  }
  book = book ?? forkBookState(createEmptyPairBook(offer.bucketWidthTicks));
  if (!pass.sweptPairs.has(offer.bookKey)) {
    pass.sweptPairs.add(offer.bookKey);
    const { book: swept, removed } = sweepSamePairOutOfBandOffers(
      pass,
      offer.bookKey,
      offer.pairPolicy,
      offer.hasExplicitPairPolicy,
      book,
    );
    if (removed > 0) {
      book = swept;
      pass.bookCache.set(offer.bookKey, book);
      pass.bookUpdates.push({ pairId: offer.bookKey, book });
    }
  }
  const makerOptions = {
    suspendedOrderIds: pass.suspendedSameOrderIds,
    makerDisposition: (order: Parameters<typeof classifySameBookMaker>[2]) =>
      classifySameBookMaker(pass, offer.bookKey, order),
  };
  return {
    book,
    bestBid: getBestBid(book, makerOptions),
    bestAsk: getBestAsk(book, makerOptions),
  };
};

export const prepareSameOffer = (pass: SameOrderbookPass, offer: MaterializedSameOffer): PreparedSameOffer | null => {
  const opened = openSweptSameBook(pass, offer);
  // Sweeping an older out-of-band order of the same Account may have consumed its last headroom slot.
  if (pass.hubState.accounts.has(offer.accountId) && remainingSameAccountHeadroom(pass, offer.accountId) <= 0) {
    return null;
  }
  const band = evaluateSameOrderbookPriceBand({
    priceTicks: offer.priceTicks,
    side: offer.side,
    bestBid: opened.bestBid,
    bestAsk: opened.bestAsk,
    pairPolicy: offer.pairPolicy,
    hasExplicitPairPolicy: offer.hasExplicitPairPolicy,
  });
  if (band.rejectReason) {
    orderbookSameLog.debug('offer.reject_price_band', {
      offer: shortOrder(offer.offer.offerId, 8),
      account: shortId(offer.accountId, 8),
      reason: band.rejectReason,
      message: band.rejectMessage,
    });
    cancelSameOffer(pass, offer.offer, band.rejectReason);
    return null;
  }
  if (band.warnMessage) {
    orderbookSameLog.debug('offer.price_band_warning', {
      offer: shortOrder(offer.offer.offerId, 8),
      account: shortId(offer.accountId, 8),
      message: band.warnMessage,
    });
  }
  pass.orderbookOfferMeta.set(offer.namespacedOrderId, {
    ...offer.offer,
    accountId: offer.accountId,
    priceTicks: offer.priceTicks,
  });
  return { ...offer, ...opened };
};

export const keepIdenticalRestingOrder = (pass: SameOrderbookPass, prepared: PreparedSameOffer): boolean => {
  const existing = getBookOrder(prepared.book, prepared.namespacedOrderId);
  if (!existing) return false;
  if (
    existing.ownerId !== prepared.makerId ||
    existing.side !== prepared.side ||
    existing.qtyLots !== prepared.qtyLots ||
    existing.priceTicks !== prepared.priceTicks
  ) {
    orderbookSameLog.debug('order.cache_mismatch', {
      offer: shortOrder(prepared.offer.offerId, 8),
      account: shortId(prepared.accountId, 8),
      storedPrice: existing.priceTicks.toString(),
      canonicalPrice: prepared.priceTicks.toString(),
      storedQty: existing.qtyLots.toString(),
      canonicalQty: prepared.qtyLots.toString(),
    });
    throw haltRuntimeFailure(
      'ORDERBOOK_CACHE_MISMATCH',
      `ORDERBOOK_CACHE_MISMATCH: pair=${prepared.bookKey} ` + `order=${prepared.namespacedOrderId}`,
    );
  }
  orderbookSameLog.debug('order.resting', {
    offer: shortOrder(prepared.offer.offerId, 8),
    account: shortId(prepared.accountId, 8),
    price: prepared.priceTicks.toString(),
    qty: prepared.qtyLots.toString(),
  });
  pass.bookCache.set(prepared.bookKey, prepared.book);
  return true;
};
