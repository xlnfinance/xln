import { accountMempoolHeadroom } from '../../../../../account/input/mempool';
import type { AccountReplica, AccountTx } from '../../../../../types/account';
import { halt } from '../../../processing/failures';

import type { EntityInput, EntityState } from '../../../../types';
import {
  applyCommand,
  commitBookOverlay,
  getBookOrder,
  getOrderbookPairsForOrder,
  type BookState,
  type OrderbookExtState,
} from '../../../../../books/swap';
import { createStructuredLogger, shortId, shortOrder } from '../../../../../support/logger';
import { normalizeEntityRef } from '../../../../../support/boundary-guards';
import {
  buildCrossJurisdictionCancelInstruction,
  type CrossJurisdictionFillInstruction,
} from '../../../../../extensions/cross-j/orderbook';
import { crossJurisdictionBookOwnerRef } from '../../../../../extensions/cross-j/market';
import { buildCrossJurisdictionBookRemovalOutput } from '../../../j-events-htlc/cross-j-outputs';
import { liveSourceOrderRoute } from '../../../j-events-htlc/cross-jurisdiction-helpers';
import { workingBook } from './helpers';
import {
  hasQueuedSwapResolveForEntityState,
  queueUniqueSwapResolveForEntityState,
  type AccountTxTarget,
} from './queue';
import type {
  MatchResult,
  SwapCancelRequestEvent,
} from './offers';
import { buildSwapCancellation, swapKey } from '../../../../../books/swap/swap-execution';

const orderbookLog = createStructuredLogger('orderbook');

export interface RoutedOrderbookCancels {
  localBookCancels: SwapCancelRequestEvent[];
  outputs: EntityInput[];
}

/**
 * A cross-j cancel commits on the source Account, while the canonical book can
 * belong to the source hub's sibling Entity. Route that book mutation through
 * the trusted local Runtime cascade; the fill notice that answers it then
 * requests the clear on the source Hub.
 */
export function routeRemoteCrossJurisdictionBookCancels(
  sourceHubState: EntityState,
  cancels: SwapCancelRequestEvent[],
): RoutedOrderbookCancels {
  const localBookCancels: SwapCancelRequestEvent[] = [];
  const outputs: EntityInput[] = [];
  const currentEntityId = normalizeEntityRef(sourceHubState.entityId);

  for (const cancel of cancels) {
    const route = liveSourceOrderRoute(sourceHubState, cancel.accountId, cancel.offerId);
    if (!route) {
      localBookCancels.push(cancel);
      continue;
    }

    const sourceHubEntityId = normalizeEntityRef(route.source.counterpartyEntityId);
    if (currentEntityId !== sourceHubEntityId) {
      throw halt(
        'CROSS_J_CANCEL_SOURCE_HUB_REQUIRED',
        `offer=${cancel.offerId}:entity=${currentEntityId}:sourceHub=${sourceHubEntityId}`,
      );
    }

    const bookOwnerEntityId = crossJurisdictionBookOwnerRef(route);
    if (bookOwnerEntityId === currentEntityId) {
      localBookCancels.push(cancel);
      continue;
    }

    outputs.push(buildCrossJurisdictionBookRemovalOutput(route));
  }

  return { localBookCancels, outputs };
}

/**
 * Apply hub-decided orderbook cancels and enqueue the account-level settlement.
 * This mutates only the orderbook extension and returns account mempool ops for
 * the entity orchestrator to commit through the normal account frame path.
 * A cross-j cancel is Hub-internal progress: the source Hub requests the clear
 * at the committed fill and the pull close settles the remainder.
 */
export function processOrderbookCancels(
  hubState: EntityState,
  cancels: SwapCancelRequestEvent[],
  stagedAccountTxs: (accountId: string) => readonly AccountTx[] = () => [],
): MatchResult {
  const accountTxs: AccountTxTarget[] = [];
  const crossJurisdictionFills: CrossJurisdictionFillInstruction[] = [];
  const workingBooks = new Map<string, BookState>();
  const queuedSwapResolutions = new Set<string>();
  const queuedCountByAccount = new Map<string, number>();
  // The queues stand still while cancels are read: count each long one once.
  const headroomByAccount = new Map<string, number>();
  const headroomOf = (accountId: string, account: AccountReplica): number => {
    const known = headroomByAccount.get(accountId);
    if (known !== undefined) return known;
    const headroom = accountMempoolHeadroom(account, stagedAccountTxs(accountId));
    headroomByAccount.set(accountId, headroom);
    return headroom;
  };
  const ext = hubState.orderbookExt as OrderbookExtState | undefined;
  if (!ext) throw halt('ORDERBOOK_EXTENSION_REQUIRED_FOR_CANCEL');

  for (const { offerId, accountId } of cancels) {
    const account = hubState.accounts.get(accountId);
    const accountActive = !account || (account.status ?? 'active') === 'active';
    const offer = account?.state.swapOffers.get(offerId);
    const route = offer ? undefined : liveSourceOrderRoute(hubState, accountId, offerId);
    if (!offer && !route) continue;

    const namespacedOrderId = swapKey(accountId, offerId);
    const matchingBooks: Array<{ bookKey: string; book: BookState; ownerId: string }> = [];
    for (const bookKey of getOrderbookPairsForOrder(ext, namespacedOrderId)) {
      const book = workingBook(workingBooks, ext, bookKey);
      const order = book && getBookOrder(book, namespacedOrderId);
      if (book && order) matchingBooks.push({ bookKey, book, ownerId: order.ownerId });
    }
    if (matchingBooks.length > 1) {
      throw halt('ORDERBOOK_DUPLICATE_BOOK_ORDER', ` order=${namespacedOrderId} matches=${matchingBooks.length}`);
    }
    const logged = { offer: shortOrder(offerId, 8), account: shortId(accountId, 8) };
    if (!route && accountActive && hasQueuedSwapResolveForEntityState(hubState, queuedSwapResolutions, accountId, offerId)) {
      orderbookLog.debug('cancel.deferred_pending_resolve', logged);
      continue;
    }
    if (
      !route
      && account
      && accountActive
      && headroomOf(accountId, account) - (queuedCountByAccount.get(accountId) ?? 0) <= 0
    ) {
      // Order stays resting until headroom frees and the user retries cancel;
      // never remove the book row without queueing its paired swap_resolve.
      orderbookLog.debug('cancel.skipped_mempool_full', logged);
      continue;
    }

    for (const { bookKey, book, ownerId } of matchingBooks) {
      const result = applyCommand(book, { kind: 1, ownerId, orderId: namespacedOrderId });
      if (commitBookOverlay(result.state) !== book) {
        throw halt('ORDERBOOK_CANCEL_CHILD_MERGE_FAILED', `pair=${bookKey}:order=${namespacedOrderId}`);
      }
      workingBooks.set(bookKey, book);
      orderbookLog.debug('order.cancelled', { ...logged, pair: bookKey });
    }

    if (route) {
      crossJurisdictionFills.push(buildCrossJurisdictionCancelInstruction(accountId, offerId, namespacedOrderId, route));
      orderbookLog.debug('crossj.cancel_queued', logged);
      continue;
    }
    if (!accountActive) continue;

    if (offer && queueUniqueSwapResolveForEntityState(
      accountTxs, hubState, queuedSwapResolutions, accountId, buildSwapCancellation(offer, 'cancel_request'),
    )) {
      queuedCountByAccount.set(accountId, (queuedCountByAccount.get(accountId) ?? 0) + 1);
      orderbookLog.debug(
        matchingBooks.length > 0 ? 'resolve.queued_cancel' : 'resolve.queued_cancel_missing_book_order',
        logged,
      );
    }
  }

  const bookUpdates = [...workingBooks].map(([pairId, book]) => ({ pairId, book }));
  return { accountTxs, crossJurisdictionFills, bookUpdates };
}
