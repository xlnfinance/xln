import type { BookOrderState, BookState, Side } from './core';
import type { BookPricePageTree } from './pages/page';
import { OverlayMap } from '../../protocol/state/overlay-map';
import { PersistentRadixValueMap } from '../../protocol/state/persistent-radix-value-map';

const sealOrder = (order: BookOrderState): BookOrderState => Object.freeze({ ...order });

const BOOK_ORDER_KEY_ENCODER = new TextEncoder();
const encodeBookOrderLocatorKey = (key: string): Uint8Array => {
  const raw = BOOK_ORDER_KEY_ENCODER.encode(key);
  if (raw.length === 0 || raw.length > 0xffff) throw new Error(`BOOK_ORDER_LOCATOR_KEY_BYTES:${raw.length}`);
  const encoded = new Uint8Array(raw.length + 2);
  encoded[0] = raw.length >>> 8;
  encoded[1] = raw.length;
  encoded.set(raw, 2);
  return encoded;
};
const bookOrderMapOptions = {
  radix: 16,
  ownKey: (key: string): string => key,
  keyBytes: encodeBookOrderLocatorKey,
  valueHash: (): string => { throw new Error('BOOK_ORDER_LOCATOR_HASH_FORBIDDEN'); },
  ownValue: sealOrder,
  commitment: false,
} as const;

/** RAM-only order locator overlay. Its root is never persisted or committed. */
export class BookBranchMap<Value> extends OverlayMap<string, Value> {
  /**
   * Recorded even for a key the base lacks: a frame may publish this overlay,
   * then drop an order it added, and the pair index must still hear of it.
   */
  override delete(key: string): boolean {
    const existed = super.delete(key);
    this.deleted.add(key);
    return existed;
  }
  deletedKeys(): SetIterator<string> { return this.deleted.values(); }
  /** Every key set or deleted in the overlays from this one down to `floor`, `floor` included. */
  touchedKeysDownTo(floor: ReadonlyMap<string, Value>): Set<string> {
    const touched = new Set<string>();
    let layer: ReadonlyMap<string, Value> = this;
    while (layer instanceof BookBranchMap) {
      for (const key of layer.deleted) touched.add(key);
      for (const key of layer.changes.keys()) touched.add(key);
      if (layer === floor) break;
      layer = layer.base;
    }
    return touched;
  }
  commitInto(target: BookBranchMap<Value>): void {
    for (const key of this.deleted) target.delete(key);
    for (const [key, value] of this.changes) target.set(key, value);
  }
}

/** Every committed field except the parameters and the order locator, which an overlay treats on their own. */
const bookScalars = (book: BookState) => ({
  bidPages: book.bidPages,
  askPages: book.askPages,
  nextSeq: book.nextSeq,
  tradeCount: book.tradeCount,
  tradeQtySum: book.tradeQtySum,
  lastTradePriceTicks: book.lastTradePriceTicks,
  lastAcceptedUsdAskPriceTicks: book.lastAcceptedUsdAskPriceTicks,
  eventHash: book.eventHash,
  ...(book.commitmentHash === undefined ? {} : { commitmentHash: book.commitmentHash }),
});

type BookOverlay = { -readonly [Key in keyof BookState]: BookState[Key] } & {
  readonly base: BookState;
  readonly orders: BookBranchMap<BookOrderState>;
  sealed: boolean;
};

const isOverlay = (state: BookState): state is BookOverlay => state.orders instanceof BookBranchMap;
export const isBookOverlay = (state: BookState): boolean => isOverlay(state) && !state.sealed;
const requireOverlay = (state: BookState): BookOverlay => {
  if (!isOverlay(state) || state.sealed) throw new Error('BOOK_OVERLAY_REQUIRED');
  return state;
};
export const forkBookState = (base: BookState): BookState => {
  const overlay: BookOverlay = {
    base,
    sealed: false,
    params: base.params,
    orders: new BookBranchMap(base.orders, order => ({ ...order })),
    ...bookScalars(base),
  };
  return overlay;
};

export const createPersistentBookOrderMap = (): ReadonlyMap<string, BookOrderState> =>
  PersistentRadixValueMap.empty(bookOrderMapOptions);
export const buildPersistentBookOrderMap = (
  entries: Iterable<readonly [string, BookOrderState]>,
): ReadonlyMap<string, BookOrderState> => PersistentRadixValueMap.fromMap(entries, bookOrderMapOptions);
export const getWritableBookOrder = (state: BookState, orderId: string): BookOrderState | undefined =>
  requireOverlay(state).orders.getForWrite(orderId);
export const setBookPageTree = (state: BookState, side: Side, tree: BookPricePageTree): void => {
  const overlay = requireOverlay(state);
  if (side === 0) overlay.bidPages = tree;
  else overlay.askPages = tree;
  delete overlay.commitmentHash;
};
export const commitBookOverlay = (state: BookState): BookState => {
  const overlay = requireOverlay(state);
  const { base, orders } = overlay;
  overlay.sealed = true;
  if (isOverlay(base) && !base.sealed) {
    orders.commitInto(base.orders);
    delete base.commitmentHash;
    return Object.assign(base, bookScalars(overlay));
  }
  const published = base.orders instanceof PersistentRadixValueMap
    ? base.orders as PersistentRadixValueMap<string, BookOrderState>
    : PersistentRadixValueMap.fromMap(base.orders, bookOrderMapOptions);
  return {
    params: Object.freeze({ ...overlay.params }),
    orders: published.foldMutations(orders.mutations()),
    ...bookScalars(overlay),
  };
};
export const commitBookOverlayInto = (state: BookState, parent: BookState): BookState => {
  let current = state;
  while (current !== parent) {
    if (!isOverlay(current)) throw new Error('BOOK_OVERLAY_PARENT_MISMATCH');
    const directParent = current.base;
    const next = commitBookOverlay(current);
    if (directParent === parent && next !== parent) return next;
    current = next;
  }
  return parent;
};
