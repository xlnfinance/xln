import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';

import {
  type BookOrderState,
  canonicalPair,
  equalSwapPairDimensions,
  forkBookState,
  getBestAsk,
  getBestBid,
  getBookOrder,
} from '../../../../../../books/swap';
import { createStructuredLogger, shortId, shortOrder } from '../../../../../../support/logger';
import { swapKey, type SameJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { createEmptyPairBook, deriveSameOrderbookMaterialization, evaluateSameOrderbookPriceBand } from '../helpers';
import { hasQueuedSwapResolveForEntityState } from '../queue';
import {
  awaitsTokenDebit,
  cancelSameOffer,
  classifySameBookMaker,
  remainingSameAccountHeadroom,
  sweepSamePairOutOfBandOffers,
  type SameOrderbookPass,
} from './pass';
import type { MaterializedSameOffer, PreparedSameOffer } from './offer-types';

const orderbookSameLog = createStructuredLogger('orderbook.same');

type SameOfferCandidate = MaterializedSameOffer & { resting: boolean };

export const materializeSameOffer = (
  pass: SameOrderbookPass,
  offer: SameJurisdictionWorkingOrderbookOffer,
): SameOfferCandidate | null => {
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
  // The ACK of a partial fill upserts the remainder. Only a matching live row has passed entry already.
  const { pairId } = canonicalPair(offer.giveTokenId, offer.wantTokenId);
  const book = pass.bookCache.get(pairId) ?? pass.ext.books.get(pairId);
  const existing = book && getBookOrder(book, swapKey(accountId, offer.offerId));
  const materialized = deriveSameOrderbookMaterialization(offer, existing ? 0n : pass.minTradeSize, pass.anchoredTokenIds);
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
  const candidate = {
    offer,
    accountId,
    resting: Boolean(existing),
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
  if (existing) assertIdenticalRestingOrder(existing, candidate);
  return candidate;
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

export const prepareSameOffer = (pass: SameOrderbookPass, offer: SameOfferCandidate): PreparedSameOffer | null => {
  const opened = openSweptSameBook(pass, offer);
  // Sweeping an older out-of-band order of the same Account may have consumed its last headroom slot.
  if (pass.hubState.accounts.has(offer.accountId) && remainingSameAccountHeadroom(pass, offer.accountId) <= 0) {
    return null;
  }
  const prepared = { ...offer, ...opened };
  // A sweep can retire this row. Never recreate it or change its FIFO position on an ACK.
  if (offer.resting) return opened.book.orders.has(offer.namespacedOrderId) ? prepared : null;
  // Defer only crossing takers while an un-ACKed debit or settlement hides their capacity;
  // non-crossing makers still rest on the book suspended until ACK.
  const crossesEligible = offer.side === 1
    ? opened.bestBid !== null && offer.priceTicks <= opened.bestBid
    : opened.bestAsk !== null && offer.priceTicks >= opened.bestAsk;
  if (crossesEligible) {
    const account = pass.hubState.accounts.get(offer.accountId);
    if (account && awaitsTokenDebit(pass, offer.accountId, account, offer.offer.wantTokenId)) {
      return null;
    }
  }
  const band = evaluateSameOrderbookPriceBand(prepared);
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
  return prepared;
};

const assertIdenticalRestingOrder = (existing: BookOrderState, prepared: MaterializedSameOffer): void => {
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
};
