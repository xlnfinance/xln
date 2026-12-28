import { halt } from '../../../../processing/failures';

import {
  applyCommand,
  commitBookOverlay,
  type BookOrderState,
  type BookState,
} from '../../../../../../books/swap';
import { createStructuredLogger, shortOrder } from '../../../../../../support/logger';
import { crossMarketOfferLots, parseNamespacedOrderId } from '../helpers';
import { requireCrossMarketOffer } from './pass';
import type { CrossOrderbookPass } from './types';

const orderbookCrossLog = createStructuredLogger('orderbook.cross');

const isWorkingCrossRouteStatus = (status: string | undefined): boolean =>
  status === 'resting' || status === 'partially_filled';

export const removeCrossBookOrder = (
  book: BookState,
  { ownerId, orderId }: Readonly<BookOrderState>,
): void => {
  commitBookOverlay(applyCommand(book, {
    kind: 1,
    ownerId,
    orderId,
  }).state);
};

export const classifyCrossBookMaker = (
  pass: CrossOrderbookPass,
  pairId: string,
  order: Readonly<BookOrderState>,
): 'eligible' | 'cancel' => {
  const orderId = order.orderId;
  const { accountId, offerId } = parseNamespacedOrderId(
    orderId,
    'ORDERBOOK_CROSS_J_MALFORMED_BOOK_ORDER',
  );
  const account = pass.hubState.accounts.get(accountId);
  // An order of another source Hub is intentionally represented without a
  // local AccountReplica. Only a locally owned Account can enter dispute here.
  if (account && account.status !== 'active') {
    orderbookCrossLog.debug('book.remove_disputed_account', {
      pair: pairId,
      order: shortOrder(orderId, 20),
      account: accountId.slice(-8),
    });
    return 'cancel';
  }
  const status = pass.hubState.crossJurisdictionSwaps?.get(offerId)?.status;
  if (status && !isWorkingCrossRouteStatus(status)) {
    orderbookCrossLog.debug('book.remove_non_working', {
      pair: pairId,
      order: shortOrder(orderId, 20),
      status,
    });
    return 'cancel';
  }
  const meta = requireCrossMarketOffer(pass, orderId);
  const canonicalQty = crossMarketOfferLots(meta);
  if (
    meta.pairId !== pairId ||
    order.side !== meta.side ||
    order.priceTicks !== meta.priceTicks ||
    order.ownerId !== meta.makerId ||
    order.qtyLots !== canonicalQty
  ) {
    throw halt(
      'ORDERBOOK_CROSS_J_CACHE_MISMATCH',
      ` pair=${pairId} order=${orderId} storedPair=${pairId} canonicalPair=${meta.pairId}`
      + ` storedOwner=${order.ownerId} canonicalOwner=${meta.makerId} storedQty=${order.qtyLots} canonicalQty=${canonicalQty}`
      + ` storedPrice=${order.priceTicks} canonicalPrice=${meta.priceTicks}`,
    );
  }
  return 'eligible';
};
