import type { SameJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { commitBookOverlayInto, getBookOrders } from '../../../../../../books/swap';
import { markWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import { haltRuntimeFailure } from '../../../../../../protocol/errors/failure-taxonomy';
import { SwapNetAuthorizationError } from '../../../../../../account/swap/swap-net-authorization';
import { deriveSameOrderbookMaterialization } from '../helpers';
import {
  keepIdenticalRestingOrder,
  materializeSameOffer,
  openSweptSameBook,
  prepareSameOffer,
} from './admission';
import { applySameOfferCommand, resumeCrossedSameBook } from './command';
import { processSameCommandEvents, rejectFeeUnauthorizedOffer } from './results';
import {
  containSamePairFailure,
  buildLiveSameOfferMeta,
  classifySameBookMaker,
  type SameOrderbookPass,
} from './pass';
import type { PreparedSameOffer } from './offer-types';

type SameCommandResult = NonNullable<ReturnType<typeof applySameOfferCommand>>;

const commitSameCommandResult = (
  pass: SameOrderbookPass,
  offer: PreparedSameOffer,
  result: SameCommandResult,
): void => {
  try {
    processSameCommandEvents(pass, offer, result);
    const accepted = result.events.some(event => event.type === 'TRADE') ||
      !result.events.some(event => event.type === 'REJECT');
    // Rejected first orders cannot establish consensus pair dimensions.
    if (accepted) pass.ext.pairDimensions.set(offer.bookKey, {
      baseTokenDecimals: offer.baseTokenDecimals,
      quoteTokenDecimals: offer.quoteTokenDecimals,
    });
    // Earlier commands in this pass own a pair before ext.books is published.
    // Keep their cancellation event hash even when the last maker is removed.
    const pairExists = pass.bookCache.has(offer.bookKey) || pass.ext.books.has(offer.bookKey);
    if (!accepted && !pairExists && result.state.orders.size === 0) return;
    const acceptedBook = commitBookOverlayInto(result.state, offer.book);
    pass.bookCache.set(offer.bookKey, acceptedBook);
    pass.bookUpdates.push({ pairId: offer.bookKey, book: acceptedBook });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof SwapNetAuthorizationError) {
      rejectFeeUnauthorizedOffer(pass, offer);
      return;
    }
    containSamePairFailure(
      offer.bookKey,
      offer.accountId,
      offer.offer.offerId,
      message,
    );
  }
};

/**
 * An admitted row passed the entry gates once. A partial fill may leave it under the minimum size and
 * other trades may move the band away from it, so neither gate may judge it again; the matcher has
 * already compared the row with its committed offer in classifySameBookMaker.
 */
const prepareRestingOrder = (
  pass: SameOrderbookPass,
  pairId: string,
  orderId: string,
): PreparedSameOffer => {
  const live = buildLiveSameOfferMeta(pass, orderId);
  const working = live && markWorkingOrderbookOffer(live);
  const materialized = working?.orderbookKind === 'same-jurisdiction'
    ? deriveSameOrderbookMaterialization(working, 0n, pass.anchoredTokenIds)
    : null;
  if (!working || working.orderbookKind !== 'same-jurisdiction' || materialized?.kind !== 'ok') {
    throw haltRuntimeFailure(
      'ORDERBOOK_CACHE_MISMATCH',
      `ORDERBOOK_CACHE_MISMATCH: pair=${pairId} order=${orderId}`,
    );
  }
  const offer = { ...materialized.order, offer: working, accountId: working.accountId, bookKey: pairId };
  return { ...offer, ...openSweptSameBook(pass, offer) };
};

const drainCrossedSameBook = (
  pass: SameOrderbookPass,
  seed: PreparedSameOffer,
): void => {
  let current = seed;
  const limit = seed.book.orders.size;
  for (let resumedCount = 0; ; resumedCount += 1) {
    const resumed = resumeCrossedSameBook(pass, current);
    if (!resumed) return;
    if (resumedCount >= limit) {
      throw haltRuntimeFailure(
        'ORDERBOOK_SAME_DRAIN_NON_TERMINATING',
        `ORDERBOOK_SAME_DRAIN_NON_TERMINATING: pair=${seed.bookKey} limit=${limit}`,
      );
    }
    const taker = prepareRestingOrder(pass, seed.bookKey, resumed.takerOrderId);
    commitSameCommandResult(pass, taker, resumed);
    const nextBook = pass.bookCache.get(seed.bookKey);
    if (!nextBook) {
      throw haltRuntimeFailure(
        'ORDERBOOK_CACHE_MISMATCH',
        `ORDERBOOK_CACHE_MISMATCH: pair=${seed.bookKey} missing-after-resume`,
      );
    }
    current = { ...current, book: nextBook };
  }
};

export const resumeCrossedSameOrderbookPair = (
  pass: SameOrderbookPass,
  pairId: string,
): void => {
  const book = pass.bookCache.get(pairId) ?? pass.ext.books.get(pairId);
  if (!book) return;
  const seed = getBookOrders(book).find(order => classifySameBookMaker(pass, pairId, order) === 'eligible');
  if (seed) drainCrossedSameBook(pass, prepareRestingOrder(pass, pairId, seed.orderId));
};

export const processSameOrderbookOffer = (
  pass: SameOrderbookPass,
  offer: SameJurisdictionWorkingOrderbookOffer,
): void => {
  const materialized = materializeSameOffer(pass, offer);
  if (!materialized) return;
  const prepared = prepareSameOffer(pass, materialized);
  if (!prepared) return;
  if (keepIdenticalRestingOrder(pass, prepared)) {
    drainCrossedSameBook(pass, prepared);
    return;
  }
  const result = applySameOfferCommand(pass, prepared);
  if (!result) return;
  commitSameCommandResult(pass, prepared, result);
};
