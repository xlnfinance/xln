import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityState } from '../../../entity/types';
import type { RuntimeOverlayRecord } from '../../../types/account';
import {
  applyCommand,
  commitBookOverlay,
  getBookOrder,
  getOrderbookPairsForOrder,
  isBookOverlay,
  materializeCommittedRemainder,
  MAX_ORDERBOOK_QTY_LOTS,
  reduceBookOrderQuantity,
  replaceOrderbookPair,
  type BookOrderState,
  type BookState,
  type OrderbookExtState,
} from '..';
import { normalizeEntityRef } from '../../../support/boundary-guards';

const crossJurisdictionBookOrderId = (route: CrossJurisdictionSwapRoute): string =>
  `${normalizeEntityRef(route.source.entityId)}:${route.orderId}`;

type BookOrderMatch = { ext: OrderbookExtState; pairId: string; book: BookState; order: BookOrderState };

const bookOrdersById = (state: EntityState, orderId: string): BookOrderMatch[] => {
  const ext = state.orderbookExt as OrderbookExtState | undefined;
  if (!ext) return [];
  return getOrderbookPairsForOrder(ext, orderId).flatMap((pairId) => {
    const book = ext.books.get(pairId);
    const order = book && getBookOrder(book, orderId);
    return order ? [{ ext, pairId, book, order }] : [];
  });
};

const findBookOrder = (state: EntityState, orderId: string): BookOrderMatch | undefined => {
  const matches = bookOrdersById(state, orderId);
  if (matches.length > 1) {
    throw haltRuntimeFailure("ORDERBOOK_DUPLICATE_BOOK_ORDER", `ORDERBOOK_DUPLICATE_BOOK_ORDER: order=${orderId} matches=${matches.length}`);
  }
  return matches[0];
};

/** The working fork goes back to the frame's overlay when there is one, else straight to the published book. */
const publishBook = (
  state: EntityState,
  { ext, pairId, book }: Omit<BookOrderMatch, 'order'>,
  working: BookState,
  storageChanges: RuntimeOverlayRecord[],
): void => {
  replaceOrderbookPair(ext, pairId, isBookOverlay(book) ? commitBookOverlay(working) : working);
  storageChanges.push({ family: 'book', entityId: state.entityId, pairId });
};

export const removeBookOrderByIdWithPair = (
  state: EntityState,
  namespacedOrderId: string,
  storageChanges: RuntimeOverlayRecord[],
): string | null => {
  const match = findBookOrder(state, namespacedOrderId);
  if (!match) return null;
  const result = applyCommand(match.book, {
    kind: 1,
    ownerId: match.order.ownerId,
    orderId: namespacedOrderId,
  });
  publishBook(state, match, result.state, storageChanges);
  return match.pairId;
};

export const removeBookOrderById = (
  state: EntityState,
  namespacedOrderId: string,
  storageChanges: RuntimeOverlayRecord[],
): boolean => removeBookOrderByIdWithPair(state, namespacedOrderId, storageChanges) !== null;

export const removeCrossJurisdictionBookOrder = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  storageChanges: RuntimeOverlayRecord[],
): boolean => removeBookOrderById(state, crossJurisdictionBookOrderId(route), storageChanges);

export const hasCrossJurisdictionBookOrder = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): boolean => bookOrdersById(state, crossJurisdictionBookOrderId(route)).length > 0;

export const resizeCrossJurisdictionBookOrder = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  nextQtyLots: bigint,
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
  const namespacedOrderId = crossJurisdictionBookOrderId(route);
  if (nextQtyLots <= 0n || nextQtyLots > MAX_ORDERBOOK_QTY_LOTS) {
    throw haltRuntimeFailure("ORDERBOOK_RESIZE_INVALID", `ORDERBOOK_RESIZE_INVALID: order=${namespacedOrderId} qty=${nextQtyLots.toString()}`);
  }
  const match = findBookOrder(state, namespacedOrderId);
  if (!match) return false;
  if (nextQtyLots === match.order.qtyLots) return true;

  // This is not matcher repair. Cross-j book quantity changes only when the
  // book owner applies a committed fill.
  publishBook(state, match, reduceBookOrderQuantity(match.book, namespacedOrderId, nextQtyLots), storageChanges);
  return true;
};

export const materializeCrossJurisdictionBookRemainder = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  { pairId, ...terms }: { pairId: string } & Pick<BookOrderState, 'ownerId' | 'side' | 'priceTicks' | 'qtyLots'>,
  storageChanges: RuntimeOverlayRecord[],
): boolean => {
  const ext = state.orderbookExt as OrderbookExtState | undefined;
  if (!ext) return false;
  const namespacedOrderId = crossJurisdictionBookOrderId(route);
  if (getOrderbookPairsForOrder(ext, namespacedOrderId).length > 0) {
    throw haltRuntimeFailure("ORDERBOOK_REMAINDER_ALREADY_PRESENT", `ORDERBOOK_REMAINDER_ALREADY_PRESENT: order=${namespacedOrderId}`);
  }
  const book = ext.books.get(pairId);
  if (!book) return false;
  const working = materializeCommittedRemainder(book, { orderId: namespacedOrderId, ...terms });
  publishBook(state, { ext, pairId, book }, working, storageChanges);
  return true;
};
