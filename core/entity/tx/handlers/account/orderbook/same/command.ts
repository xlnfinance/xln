import { sameMatchCapacity, type CommandPendingResolves } from './capacity';
import {
  applyCommand,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  OrderbookCapacityError,
  resumeCrossedBook,
  type ApplyCommandOptions,
} from '../../../../../../books/swap';
import { createStructuredLogger, shortId, shortOrder } from '../../../../../../support/logger';
import {
  cancelSameOffer,
  sameMakerOptions,
  samePairFailure,
  type SameOrderbookPass,
} from './pass';
import type { PreparedSameOffer } from './offer-types';

const orderbookSameLog = createStructuredLogger('orderbook.same');

const rejectFullBook = (
  pass: SameOrderbookPass,
  offer: PreparedSameOffer,
): void => {
  orderbookSameLog.debug('book.full', {
    pair: offer.bookKey,
    maxOrders: offer.book.params.maxOrders,
    offer: shortOrder(offer.offer.offerId, 8),
    account: shortId(offer.offer.accountId, 8),
  });
  if (cancelSameOffer(pass, offer.offer, `book-full:${offer.book.params.maxOrders}`)) {
    orderbookSameLog.debug('resolve.queued_cancel_full_book', {
      offer: shortOrder(offer.offer.offerId, 8),
      account: shortId(offer.offer.accountId, 8),
    });
  }
};

const matchOptions = (
  pass: SameOrderbookPass,
  { bookKey, baseTokenDecimals, quoteTokenDecimals }: PreparedSameOffer,
): ApplyCommandOptions => {
  // The resolves that this one command causes also take slots of the Account mempool.
  const pending: CommandPendingResolves = { dryRun: new Map(), committed: new Map(), committedStarted: false };
  return {
    ...sameMakerOptions(pass, bookKey, () => pending.committedStarted ? pending.committed : pending.dryRun),
    admitMatch: sameMatchCapacity(pass, pending),
    executionQtyMultipleAtPrice: priceTicks =>
      getSwapExactQuoteLotMultipleAtPriceForDimensions(baseTokenDecimals, quoteTokenDecimals, priceTicks),
  };
};

export const applySameOfferCommand = (
  pass: SameOrderbookPass,
  offer: PreparedSameOffer,
): ReturnType<typeof applyCommand> | null => {
  orderbookSameLog.debug('order.add', {
    maker: shortId(offer.makerId),
    order: shortOrder(offer.namespacedOrderId, 20),
    side: offer.side,
    price: offer.priceTicks.toString(),
    qty: offer.qtyLots.toString(),
  });
  try {
    return applyCommand(
      // applyCommand returns a dirty-branch child overlay. The caller keeps it
      // only after every paired Account resolve passes fee authorization.
      offer.book,
      {
        kind: 0,
        ownerId: offer.makerId,
        orderId: offer.namespacedOrderId,
        side: offer.side,
        tif: offer.offer.timeInForce,
        postOnly: false,
        priceTicks: offer.priceTicks,
        qtyLots: offer.qtyLots,
      },
      matchOptions(pass, offer),
    );
  } catch (error) {
    if (!(error instanceof OrderbookCapacityError)) throw samePairFailure(offer.bookKey, offer.offer, error);
    rejectFullBook(pass, offer);
    return null;
  }
};

export const resumeCrossedSameBook = (
  pass: SameOrderbookPass,
  offer: PreparedSameOffer,
): ReturnType<typeof resumeCrossedBook> => {
  try {
    return resumeCrossedBook(offer.book, matchOptions(pass, offer));
  } catch (error) {
    throw samePairFailure(offer.bookKey, offer.offer, error);
  }
};
