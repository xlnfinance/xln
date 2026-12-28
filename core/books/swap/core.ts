/** Pure price-page limit order book. Canonical liquidity lives only in two radix trees. */
import { invalidateBookCommitment } from './commitment';
import {
  commitBookOverlay,
  createPersistentBookOrderMap,
  forkBookState,
  getWritableBookOrder,
  setBookPageTree,
} from './book-overlay';
import {
  appendBookPricePageOrder,
  BookPageSequenceExhaustedError,
  createBookPricePageTree,
  firstLiveSlot,
  MAX_BOOK_PAGE_QTY_LOTS,
  reduceBookPricePageOrder,
  removeBookPricePageOrder,
  replaceSlot,
  type BookPricePage,
  type BookPricePageEntry,
  type BookPricePageLocation,
  type BookPricePageTree,
} from './pages/page';
import { encodeBookPricePrefix, type BookPricePageKey } from './pages/key';

export type Side = 0 | 1;
type TIF = 0 | 1 | 2;

export class OrderbookCapacityError extends Error {
  constructor() { super('Out of order slots'); this.name = 'OrderbookCapacityError'; }
}

export type OrderCmd =
  | { kind: 0; ownerId: string; orderId: string; side: Side; tif: TIF; postOnly: boolean; priceTicks: bigint; qtyLots: bigint }
  | { kind: 1; ownerId: string; orderId: string }
  | { kind: 2; ownerId: string; orderId: string; newPriceTicks: bigint | null; qtyDeltaLots: bigint };

export type BookEvent =
  | { type: 'ACK'; orderId: string; ownerId: string }
  | { type: 'REJECT'; orderId: string; ownerId: string; reason: string; blockingOrderId?: string }
  | { type: 'TRADE'; price: bigint; qty: bigint; makerOwnerId: string; takerOwnerId: string; makerOrderId: string; takerOrderId: string; makerQtyBefore: bigint; takerQtyTotal: bigint }
  | { type: 'REDUCED'; orderId: string; ownerId: string; delta: bigint; remain: bigint }
  | { type: 'CANCELED'; orderId: string; ownerId: string; reason?: 'counterparty-capacity' };

export interface BookParams { bucketWidthTicks: bigint; maxOrders: number; stpPolicy: 0 | 1 }

/** Derived RAM locator rebuilt from pages on hydration; never persisted or committed. */
export interface BookOrderState {
  orderId: string;
  ownerId: string;
  side: Side;
  priceTicks: bigint;
  qtyLots: bigint;
  seq: number;
  pageSequence: number;
  pageSlot: number;
}

export interface BookSideLevel {
  priceTicks: bigint;
  qtyLots: bigint;
  ownerIds: string[];
  orderIds: string[];
}

export interface BookState {
  readonly params: BookParams;
  readonly orders: ReadonlyMap<string, BookOrderState>;
  readonly bidPages: BookPricePageTree;
  readonly askPages: BookPricePageTree;
  readonly nextSeq: number;
  readonly tradeCount: number;
  readonly tradeQtySum: bigint;
  readonly lastTradePriceTicks: bigint;
  readonly lastAcceptedUsdAskPriceTicks: bigint;
  readonly eventHash: bigint;
  commitmentHash?: string;
}

export interface ApplyCommandOptions {
  suspendedOrderIds?: ReadonlySet<string>;
  /** Lazy external-authority verdict for a maker actually consulted by the price walk. */
  makerDisposition?: (maker: Readonly<BookOrderState>) => 'eligible' | 'suspended' | 'cancel';
  executionPriceTicksForMatch?: (maker: bigint, taker: bigint, side: Side) => bigint;
  /** reserve=false revalidates against pre-command capacity without tentative reservations. */
  admitMatch?: (maker: Readonly<BookOrderState>, takerOrderId: string, price: bigint, qty: bigint, reserve?: boolean) => 'fill' | 'cancel-maker' | 'cancel-taker';
  executionQtyMultipleAtPrice?: (priceTicks: bigint) => bigint;
}

const cacheMakerDisposition = (options: ApplyCommandOptions): ApplyCommandOptions => {
  const classify = options.makerDisposition;
  if (!classify) return options;
  const verdicts = new Map<string, 'eligible' | 'suspended' | 'cancel'>();
  return {
    ...options,
    makerDisposition: maker => {
      const cached = verdicts.get(maker.orderId);
      if (cached) return cached;
      const verdict = classify(maker);
      verdicts.set(maker.orderId, verdict);
      return verdict;
    },
  };
};

export const MAX_ORDERBOOK_QTY_LOTS = MAX_BOOK_PAGE_QTY_LOTS;
const PRIME = 0x1_0000_01n;
type MutableBookState = { -readonly [Key in keyof BookState]: BookState[Key] } & {
  orders: Map<string, BookOrderState>;
};
type PageView = readonly [BookPricePageKey, BookPricePage];

const sideTree = (state: BookState, side: Side): BookPricePageTree =>
  side === 0 ? state.bidPages : state.askPages;

const pagesByDescendingPrice = function* (tree: BookPricePageTree): Generator<PageView> {
  let emittedPrice: bigint | undefined;
  for (const [key, page] of tree.reverseEntries()) {
    if (key.priceTicks === emittedPrice) continue;
    emittedPrice = key.priceTicks;
    if (key.pageSequence === 0) {
      yield [key, page];
    } else {
      yield* tree.entriesWithPrefix(encodeBookPricePrefix(key.priceTicks));
    }
  }
};

/** Price priority is descending for bids; page sequence remains FIFO ascending. */
function* orderedPages(state: BookState, side: Side): Generator<PageView> {
  const tree = sideTree(state, side);
  if (side === 1) yield* tree.entries();
  else yield* pagesByDescendingPrice(tree);
}

function* pageOrders(side: Side, key: BookPricePageKey, page: BookPricePage): Generator<BookOrderState> {
  const { priceTicks, pageSequence } = key;
  for (let slot = page.headSlot; slot < page.nextSlot; slot += 1) {
    const entry = page.slots[slot];
    if (entry) yield { ...entry, side, priceTicks, pageSequence, pageSlot: slot };
  }
}

const findBestOrder = (
  state: BookState,
  side: Side,
  options: Pick<ApplyCommandOptions, 'suspendedOrderIds' | 'makerDisposition'>,
): BookOrderState | null => {
  for (const [key, page] of orderedPages(state, side)) {
    for (const order of pageOrders(side, key, page)) {
      if (options.suspendedOrderIds?.has(order.orderId)) continue;
      if ((options.makerDisposition?.(order) ?? 'eligible') === 'eligible') return order;
    }
  }
  return null;
};

const crosses = (side: Side, taker: bigint, maker: bigint): boolean =>
  side === 0 ? maker <= taker : maker >= taker;

const bumpHash = (state: MutableBookState, tag: number, a: bigint, b = 0n): void => {
  const a32 = Number(a & 0xffff_ffffn);
  const b32 = Number(b & 0xffff_ffffn);
  state.eventHash = (state.eventHash * PRIME + BigInt((tag * 2_654_435_761 >>> 0) ^ a32 ^ (b32 << 7))) & 0x1f_ffff_ffff_ffffn;
  invalidateBookCommitment(state);
};

const setOrderQuantity = (state: MutableBookState, orderId: string, qtyLots: bigint): void => {
  const order = getWritableBookOrder(state, orderId);
  if (!order) throw new Error(`BOOK_ORDER_INDEX_MISSING:${orderId}`);
  order.qtyLots = qtyLots;
};

const addOrder = (state: MutableBookState, input: Omit<BookOrderState, 'pageSequence' | 'pageSlot'>): void => {
  const { orderId, ownerId, qtyLots, seq } = input;
  const appended = appendBookPricePageOrder(
    sideTree(state, input.side), input.priceTicks, { orderId, ownerId, qtyLots, seq },
  );
  setBookPageTree(state, input.side, appended.tree);
  for (const moved of appended.relocated) {
    const existing = getWritableBookOrder(state, moved.orderId);
    if (existing) existing.pageSlot = moved.slot;
  }
  state.orders.set(orderId, {
    ...input,
    pageSequence: appended.location.key.pageSequence,
    pageSlot: appended.location.slot,
  });
};

const orderLocation = (order: BookOrderState): BookPricePageLocation => ({
  key: { priceTicks: order.priceTicks, pageSequence: order.pageSequence },
  slot: order.pageSlot,
});

const removeOrder = (state: MutableBookState, order: BookOrderState): void => {
  setBookPageTree(state, order.side, removeBookPricePageOrder(
    sideTree(state, order.side), orderLocation(order), order.orderId,
  ));
  state.orders.delete(order.orderId);
};

/** A maker that leaves the book without a trade. */
const cancelOrder = (state: MutableBookState, order: BookOrderState): void => {
  removeOrder(state, order);
  bumpHash(state, 5, order.priceTicks);
};

const reduceOrder = (state: MutableBookState, order: BookOrderState, qtyLots: bigint): void => {
  setBookPageTree(state, order.side, reduceBookPricePageOrder(
    sideTree(state, order.side), orderLocation(order), order.orderId, qtyLots,
  ));
  setOrderQuantity(state, order.orderId, qtyLots);
};

/** Canonical quantity reduction used by committed cross-j ACK progress. */
export const reduceBookOrderQuantity = (
  state: BookState,
  orderId: string,
  nextQtyLots: bigint,
): BookState => {
  const current = state.orders.get(orderId);
  if (!current) throw new Error(`BOOK_ORDER_INDEX_MISSING:${orderId}`);
  if (nextQtyLots <= 0n || nextQtyLots >= current.qtyLots) {
    throw new Error(`BOOK_ORDER_REDUCTION_INVALID:${orderId}`);
  }
  const mutable = forkBookState(state) as MutableBookState;
  reduceOrder(mutable, current, nextQtyLots);
  return mutable;
};

const wholeLotsAtPrice = (options: ApplyCommandOptions, priceTicks: bigint, qtyLots: bigint): bigint => {
  const multiple = options.executionQtyMultipleAtPrice?.(priceTicks) ?? 1n;
  if (multiple <= 0n) throw new Error('BOOK_EXECUTION_QTY_MULTIPLE_INVALID');
  return (qtyLots / multiple) * multiple;
};

const matchPricePages = (
  state: MutableBookState,
  taker: Readonly<{ side: Side; ownerId: string; orderId: string; priceTicks: bigint; qtyLots: bigint }>,
  events: BookEvent[],
  options: ApplyCommandOptions,
): Readonly<{ remaining: bigint; blockingOrderId?: string; capacityCancels: readonly { maker: BookOrderState; price: bigint; qty: bigint }[] }> => {
  let remaining = taker.qtyLots;
  let blocking: { orderId: string; event: BookEvent } | undefined;
  const capacityCancels: { maker: BookOrderState; price: bigint; qty: bigint }[] = [];
  const makerSide: Side = taker.side === 0 ? 1 : 0;
  for (const [key, sourcePage] of orderedPages(state, makerSide)) {
    if (remaining <= 0n || !crosses(taker.side, taker.priceTicks, key.priceTicks)) break;
    let { slots, liveCount, totalQtyLots } = sourcePage;
    const setEntry = (maker: BookOrderState, entry: BookPricePageEntry | null): void => {
      slots = replaceSlot(slots, maker.pageSlot, entry);
      if (entry !== null) return setOrderQuantity(state, maker.orderId, entry.qtyLots);
      liveCount -= 1;
      state.orders.delete(maker.orderId);
    };
    const cancelMaker = (maker: BookOrderState): void => {
      setEntry(maker, null);
      totalQtyLots -= maker.qtyLots;
      bumpHash(state, 5, maker.priceTicks);
    };
    for (const maker of pageOrders(makerSide, key, sourcePage)) {
      if (remaining <= 0n) break;
      if (options.suspendedOrderIds?.has(maker.orderId)) continue;
      const disposition = options.makerDisposition?.(maker) ?? 'eligible';
      if (disposition === 'suspended') continue;
      if (disposition === 'cancel') {
        cancelMaker(maker);
        continue;
      }
      const { orderId, ownerId } = taker;
      if (maker.ownerId === ownerId && state.params.stpPolicy === 1) {
        blocking = {
          orderId: maker.orderId,
          event: { type: 'REJECT', orderId, ownerId, reason: 'STP cancel taker', blockingOrderId: maker.orderId },
        };
        break;
      }
      const price = options.executionPriceTicksForMatch?.(maker.priceTicks, taker.priceTicks, taker.side) ?? maker.priceTicks;
      if (price <= 0n) throw new Error('BOOK_EXECUTION_PRICE_INVALID');
      const qty = wholeLotsAtPrice(options, price, maker.qtyLots < remaining ? maker.qtyLots : remaining);
      // Dust at one price cannot hide an executable order at a later price.
      if (qty <= 0n) continue;
      const admission = options.admitMatch?.(maker, orderId, price, qty) ?? 'fill';
      if (admission === 'cancel-maker') {
        capacityCancels.push({ maker, price, qty });
        cancelMaker(maker);
        events.push({ type: 'CANCELED', orderId: maker.orderId, ownerId: maker.ownerId, reason: 'counterparty-capacity' });
        continue;
      }
      if (admission === 'cancel-taker') {
        blocking = {
          orderId: maker.orderId,
          event: { type: 'REJECT', orderId, ownerId, reason: 'counterparty-capacity' },
        };
        break;
      }
      state.tradeCount += 1;
      state.tradeQtySum += qty;
      state.lastTradePriceTicks = price;
      bumpHash(state, 3, price, qty);
      events.push({
        type: 'TRADE', price, qty,
        makerOwnerId: maker.ownerId, takerOwnerId: ownerId,
        makerOrderId: maker.orderId, takerOrderId: orderId,
        makerQtyBefore: maker.qtyLots, takerQtyTotal: taker.qtyLots,
      });
      remaining -= qty;
      totalQtyLots -= qty;
      if (qty === maker.qtyLots) {
        setEntry(maker, null);
      } else {
        const remain = maker.qtyLots - qty;
        setEntry(maker, { orderId: maker.orderId, ownerId: maker.ownerId, qtyLots: remain, seq: maker.seq });
        events.push({ type: 'REDUCED', orderId: maker.orderId, ownerId: maker.ownerId, delta: -qty, remain });
        // If lot rounding left remaining > 0 after partially filling this maker,
        // continue scanning eligible liquidity (matching Rust book.rs) instead of
        // aborting FOK prematurely; if remaining === 0n both loops exit cleanly.
      }
    }
    if (slots !== sourcePage.slots) {
      const tree = sideTree(state, makerSide);
      setBookPageTree(state, makerSide, liveCount === 0
        ? tree.removed(key)
        : tree.updated(key, { ...sourcePage, headSlot: firstLiveSlot(slots), liveCount, totalQtyLots, slots }));
    }
    if (blocking) {
      events.push(blocking.event);
      return { remaining, blockingOrderId: blocking.orderId, capacityCancels };
    }
  }
  return { remaining, capacityCancels };
};

export function createBook(params: BookParams): BookState {
  if (params.bucketWidthTicks <= 0n) throw new Error('bucketWidthTicks must be positive');
  if (!Number.isFinite(params.maxOrders) || params.maxOrders <= 0) throw new Error('maxOrders must be positive');
  if (params.stpPolicy !== 0 && params.stpPolicy !== 1) throw new Error('unsupported stpPolicy');
  return {
    params: { ...params, maxOrders: Math.max(1, Math.floor(params.maxOrders)) },
    orders: createPersistentBookOrderMap(),
    bidPages: createBookPricePageTree(),
    askPages: createBookPricePageTree(),
    nextSeq: 1,
    tradeCount: 0,
    tradeQtySum: 0n,
    lastTradePriceTicks: 0n,
    lastAcceptedUsdAskPriceTicks: 0n,
    eventHash: 0n,
  };
}

export function recordAcceptedUsdAskPrice(state: BookState, priceTicks: bigint): BookState {
  if (priceTicks <= 0n) throw new Error('BOOK_USD_ASK_PRICE_INVALID');
  if (state.lastAcceptedUsdAskPriceTicks === priceTicks) return state;
  const mutable = forkBookState(state) as MutableBookState;
  mutable.lastAcceptedUsdAskPriceTicks = priceTicks;
  bumpHash(mutable, 4, priceTicks);
  return mutable;
}

export function materializeCommittedRemainder(
  state: BookState,
  input: Pick<BookOrderState, 'orderId' | 'ownerId' | 'side' | 'priceTicks' | 'qtyLots'>,
): BookState {
  if (input.qtyLots <= 0n || input.qtyLots > MAX_ORDERBOOK_QTY_LOTS) throw new Error('BOOK_REMAINDER_QTY_INVALID');
  if (input.priceTicks <= 0n) throw new Error('BOOK_REMAINDER_PRICE_INVALID');
  if (state.orders.has(input.orderId)) throw new Error('BOOK_REMAINDER_DUPLICATE');
  if (state.orders.size >= state.params.maxOrders) throw new OrderbookCapacityError();
  const mutable = forkBookState(state) as MutableBookState;
  addOrder(mutable, { ...input, seq: mutable.nextSeq });
  mutable.nextSeq += 1;
  bumpHash(mutable, 1, input.priceTicks, input.qtyLots);
  return mutable;
}

export function applyCommand(
  state: BookState,
  cmd: OrderCmd,
  options: ApplyCommandOptions = {},
): { state: BookState; events: BookEvent[] } {
  const mutable = forkBookState(state) as MutableBookState;
  const { ownerId, orderId } = cmd;
  const reject = (reason: string, unchanged: BookState = mutable): { state: BookState; events: BookEvent[] } =>
    ({ state: unchanged, events: [{ type: 'REJECT', orderId, ownerId, reason }] });
  if (cmd.kind === 2) return reject('replace unsupported');
  if (cmd.kind === 1) {
    const existing = mutable.orders.get(orderId);
    if (!existing) return reject('not found');
    if (existing.ownerId !== ownerId) return reject('not owner');
    cancelOrder(mutable, existing);
    return { state: mutable, events: [{ type: 'CANCELED', orderId, ownerId }] };
  }
  const { side, tif, postOnly, priceTicks, qtyLots } = cmd;
  const commandOptions = cacheMakerDisposition(options);
  if (qtyLots <= 0n || qtyLots > MAX_ORDERBOOK_QTY_LOTS) return reject('qty out of range');
  if (priceTicks <= 0n) return reject('price must be positive');
  if (mutable.orders.has(orderId)) return reject('duplicate orderId');
  const opposite = postOnly
    ? findBestOrder(mutable, side === 0 ? 1 : 0, commandOptions)
    : null;
  if (opposite && crosses(side, priceTicks, opposite.priceTicks)) return reject('postOnly would cross');
  const events: BookEvent[] = [];
  const matched = matchPricePages(
    mutable,
    { side, ownerId, orderId, priceTicks, qtyLots },
    events,
    commandOptions,
  );
  if (tif === 2 && matched.remaining > 0n) {
    const restored = forkBookState(state) as MutableBookState;
    const cancels: BookEvent[] = [];
    // A failed FOK has no fills or reservations. A same-account maker that
    // failed only after a tentative fill must survive; recheck the exact leg
    // against pre-command capacity, retaining only independently invalid rows.
    for (const { maker, price, qty } of matched.capacityCancels) {
      if (commandOptions.admitMatch?.(maker, orderId, price, qty, false) !== 'cancel-maker') continue;
      cancelOrder(restored, maker);
      cancels.push({ type: 'CANCELED', orderId: maker.orderId, ownerId: maker.ownerId, reason: 'counterparty-capacity' });
    }
    const rejected = reject('FOK cannot fill entirely', restored);
    return { ...rejected, events: [...cancels, ...rejected.events] };
  }
  const blocked = matched.blockingOrderId !== undefined;
  const resting = tif === 0 && !blocked ? wholeLotsAtPrice(options, priceTicks, matched.remaining) : 0n;
  if (resting > 0n) {
    if (mutable.orders.size >= mutable.params.maxOrders) throw new OrderbookCapacityError();
    try {
      addOrder(mutable, { orderId, ownerId, side, priceTicks, qtyLots: resting, seq: mutable.nextSeq });
    } catch (error) {
      if (!(error instanceof BookPageSequenceExhaustedError)) throw error;
      // Discard any tentative fills together with the unstoreable remainder.
      return reject(error.code, forkBookState(state));
    }
    mutable.nextSeq += 1;
    events.push({ type: 'ACK', orderId, ownerId });
    bumpHash(mutable, 1, priceTicks, resting);
  } else if (matched.remaining === qtyLots && !blocked) {
    // Maker cancellations do not resolve the unfilled taker's hold.
    events.push({ type: 'REJECT', orderId, ownerId, reason: 'no fill' });
  }
  return { state: mutable, events };
}

export type ResumeCrossedBookResult = { state: BookState; events: BookEvent[]; takerOrderId: string };
export function resumeCrossedBook(state: BookState, options: ApplyCommandOptions = {}): ResumeCrossedBookResult | null {
  const mutable = forkBookState(state) as MutableBookState;
  const commandOptions = cacheMakerDisposition(options);
  const bid = findBestOrder(mutable, 0, commandOptions);
  const ask = findBestOrder(mutable, 1, commandOptions);
  if (!bid || !ask || bid.priceTicks < ask.priceTicks) return null;
  if (bid.seq === ask.seq) throw new Error(`BOOK_CORRUPTION: crossed top orders share seq ${bid.seq}`);
  const taker = bid.seq > ask.seq ? bid : ask;
  const events: BookEvent[] = [];
  const matched = matchPricePages(mutable, taker, events, commandOptions);
  if (matched.blockingOrderId !== undefined) {
    cancelOrder(mutable, taker);
  } else if (matched.remaining < taker.qtyLots) {
    // Account settlement releases residual dust at the taker's limit price.
    // Resumed matching must retain the same exact-quote lots as new admission.
    const resting = wholeLotsAtPrice(options, taker.priceTicks, matched.remaining);
    if (resting === 0n) removeOrder(mutable, taker);
    else reduceOrder(mutable, taker, resting);
  }
  if (events.length === 0) return null;
  return { state: mutable, events, takerOrderId: taker.orderId };
}

type MakerFilter = Pick<ApplyCommandOptions, 'suspendedOrderIds' | 'makerDisposition'>;
/** Without a maker filter the edge page of the tree already carries the best price. */
export const getBestBid = (state: BookState, options?: MakerFilter): bigint | null =>
  (options ? findBestOrder(state, 0, options) : state.bidPages.lastEntry()?.[0])?.priceTicks ?? null;
export const getBestAsk = (state: BookState, options?: MakerFilter): bigint | null =>
  (options ? findBestOrder(state, 1, options) : state.askPages.firstEntry()?.[0])?.priceTicks ?? null;
export const getBookOrder = (state: BookState, orderId: string): BookOrderState | null =>
  state.orders.get(orderId) ?? null;
const bySequence = (left: BookOrderState, right: BookOrderState): number => left.seq - right.seq;
export const getBookOrders = (state: BookState): BookOrderState[] =>
  Array.from(state.orders.values()).sort(bySequence);

/** Try the oldest row before sorting. Eligibility reads Account state once per row, strictly in seq order. */
export const findBookOrderBySequence = (
  state: BookState,
  accepts: (order: BookOrderState) => boolean,
): BookOrderState | undefined => {
  const rows = Array.from(state.orders.values());
  let oldest = rows[0];
  if (!oldest) return undefined;
  let index = 0;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row && row.seq < oldest.seq) {
      index = i;
      oldest = row;
    }
  }
  if (accepts(oldest)) return oldest;
  rows.splice(index, 1);
  return rows.sort(bySequence).find(accepts);
};

/** Visit only Patricia tails outside the accepted price interval. */
export function* bookOrdersOutsidePriceRange(
  state: BookState,
  minPriceTicks: bigint,
  maxPriceTicks: bigint,
): Generator<BookOrderState> {
  if (minPriceTicks <= 0n || maxPriceTicks < minPriceTicks) {
    throw new Error('BOOK_PRICE_RANGE_INVALID');
  }
  for (const side of [0, 1] as const) {
    const tree = sideTree(state, side);
    for (const [key, page] of tree.entries()) {
      if (key.priceTicks >= minPriceTicks) break;
      yield* pageOrders(side, key, page);
    }
    for (const [key, page] of pagesByDescendingPrice(tree)) {
      if (key.priceTicks <= maxPriceTicks) break;
      yield* pageOrders(side, key, page);
    }
  }
}

/** Bounded transport projection; canonical state remains the full page trees. */
export function projectBookDepth(
  state: BookState,
  maxLevelsPerSide = 5,
  maxOrdersPerLevel = 20,
): BookState {
  const { nextSeq, tradeCount, tradeQtySum, lastTradePriceTicks, lastAcceptedUsdAskPriceTicks, eventHash } = state;
  const projected = forkBookState({
    ...createBook(state.params),
    nextSeq, tradeCount, tradeQtySum, lastTradePriceTicks, lastAcceptedUsdAskPriceTicks, eventHash,
  }) as MutableBookState;
  for (const side of [0, 1] as const) {
    for (const level of getBookSideLevels(state, side, maxLevelsPerSide)) {
      for (const orderId of level.orderIds.slice(0, maxOrdersPerLevel)) {
        const source = state.orders.get(orderId);
        if (!source) throw new Error(`BOOK_VIEW_ORDER_MISSING:${orderId}`);
        addOrder(projected, source);
      }
    }
  }
  return commitBookOverlay(projected);
}

export function getBookSideLevels(state: BookState, side: Side, depth = 10): BookSideLevel[] {
  const levels: BookSideLevel[] = [];
  let currentOwners = new Set<string>();
  for (const [key, page] of orderedPages(state, side)) {
    let level = levels.at(-1);
    if (!level || level.priceTicks !== key.priceTicks) {
      if (levels.length >= depth) break;
      level = { priceTicks: key.priceTicks, qtyLots: 0n, ownerIds: [], orderIds: [] };
      levels.push(level);
      currentOwners = new Set<string>();
    }
    for (const order of pageOrders(side, key, page)) {
      level.qtyLots += order.qtyLots;
      if (!currentOwners.has(order.ownerId)) {
        currentOwners.add(order.ownerId);
        level.ownerIds.push(order.ownerId);
      }
      level.orderIds.push(order.orderId);
    }
  }
  return levels;
}

export function computeBookHash(state: BookState): string {
  const text = `${state.eventHash}|${state.tradeCount}|${state.tradeQtySum}|${getBestBid(state) ?? '-'}|${getBestAsk(state) ?? '-'}`;
  let hash = 0n;
  for (const char of text) hash = (hash * 31n + BigInt(char.charCodeAt(0))) & 0xffff_ffff_ffff_ffffn;
  return hash.toString(16).padStart(16, '0');
}

export function renderAscii(state: BookState, depth = 10): string {
  const bids = getBookSideLevels(state, 0, depth);
  const asks = getBookSideLevels(state, 1, depth);
  const rows = ['BID | ASK'];
  for (let index = 0; index < depth; index += 1) {
    const bid = bids[index];
    const ask = asks[index];
    rows.push(`${bid ? `${bid.priceTicks}:${bid.qtyLots}` : '-'} | ${ask ? `${ask.priceTicks}:${ask.qtyLots}` : '-'}`);
  }
  return rows.join('\n');
}
