import { haltRuntimeFailure } from "../../../../../protocol/errors/failure-taxonomy";
import { accountMempoolHeadroom } from '../../../../../account/input/mempool';
import type { AccountTx } from '../../../../../types/account';

import type { EntityInput, EntityState } from '../../../../types';
import {
  applyCommand,
  commitBookOverlay,
  forkBookState,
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
      throw haltRuntimeFailure("CROSS_J_CANCEL_SOURCE_HUB_REQUIRED", `CROSS_J_CANCEL_SOURCE_HUB_REQUIRED:offer=${cancel.offerId}:` +
          `entity=${currentEntityId}:sourceHub=${sourceHubEntityId}`);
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
  const ext = hubState.orderbookExt as OrderbookExtState | undefined;
  if (!ext) throw haltRuntimeFailure("ORDERBOOK_EXTENSION_REQUIRED_FOR_CANCEL", 'ORDERBOOK_EXTENSION_REQUIRED_FOR_CANCEL');

  for (const { offerId, accountId } of cancels) {
    const account = hubState.accounts.get(accountId);
    const accountActive = !account || (account.status ?? 'active') === 'active';
    const offer = account?.state.swapOffers.get(offerId);
    const route = offer ? undefined : liveSourceOrderRoute(hubState, accountId, offerId);
    if (!offer && !route) continue;

    const namespacedOrderId = swapKey(accountId, offerId);
    let orderbookCancelled = false;
    const matchingBooks: Array<{ bookKey: string; book: BookState; ownerId: string }> = [];

    for (const bookKey of getOrderbookPairsForOrder(ext, namespacedOrderId)) {
      const source = workingBooks.get(bookKey) ?? ext.books.get(bookKey);
      if (!source) continue;
      const book = workingBooks.get(bookKey) ?? forkBookState(source);
      const existingOrder = getBookOrder(book, namespacedOrderId);
      if (!existingOrder) continue;
      matchingBooks.push({ bookKey, book, ownerId: existingOrder.ownerId });
    }

    if (matchingBooks.length > 1) {
      throw haltRuntimeFailure("ORDERBOOK_DUPLICATE_BOOK_ORDER", `ORDERBOOK_DUPLICATE_BOOK_ORDER: order=${namespacedOrderId} matches=${matchingBooks.length}`);
    }
    if (!route && accountActive && hasQueuedSwapResolveForEntityState(hubState, queuedSwapResolutions, accountId, offerId)) {
      orderbookLog.debug('cancel.deferred_pending_resolve', { offer: shortOrder(offerId, 8), account: shortId(accountId, 8) });
      continue;
    }
    if (
      !route
      && account
      && accountActive
      && accountMempoolHeadroom(account) - stagedAccountTxs(accountId).length - (queuedCountByAccount.get(accountId) ?? 0) <= 0
    ) {
      // Order stays resting until headroom frees and the user retries cancel;
      // never remove the book row without queueing its paired swap_resolve.
      orderbookLog.debug('cancel.skipped_mempool_full', { offer: shortOrder(offerId, 8), account: shortId(accountId, 8) });
      continue;
    }

    for (const { bookKey, book, ownerId } of matchingBooks) {
      const result = applyCommand(book, {
        kind: 1,
        ownerId,
        orderId: namespacedOrderId,
      });
      if (commitBookOverlay(result.state) !== book) {
        throw haltRuntimeFailure(
          'ORDERBOOK_CANCEL_CHILD_MERGE_FAILED',
          `ORDERBOOK_CANCEL_CHILD_MERGE_FAILED:pair=${bookKey}:order=${namespacedOrderId}`,
        );
      }
      workingBooks.set(bookKey, book);
      orderbookLog.debug('order.cancelled', { offer: shortOrder(offerId, 8), account: shortId(accountId, 8), pair: bookKey });
      orderbookCancelled = true;
    }

    if (route) {
      crossJurisdictionFills.push(buildCrossJurisdictionCancelInstruction(
        accountId,
        offerId,
        namespacedOrderId,
        route,
      ));
      orderbookLog.debug('crossj.cancel_queued', { offer: shortOrder(offerId, 8), account: shortId(accountId, 8) });
      continue;
    }
    if (!accountActive) continue;

    if (offer && queueUniqueSwapResolveForEntityState(accountTxs, hubState, queuedSwapResolutions, accountId, buildSwapCancellation(offer, 'cancel_request'))) {
      queuedCountByAccount.set(accountId, (queuedCountByAccount.get(accountId) ?? 0) + 1);
      if (!orderbookCancelled) {
        orderbookLog.debug('resolve.queued_cancel_missing_book_order', { offer: shortOrder(offerId, 8), account: shortId(accountId, 8) });
      } else {
        orderbookLog.debug('resolve.queued_cancel', { offer: shortOrder(offerId, 8), account: shortId(accountId, 8) });
      }
    }
  }

  const bookUpdates = [...workingBooks].map(([pairId, book]) => ({ pairId, book }));
  return { accountTxs, crossJurisdictionFills, bookUpdates };
}
