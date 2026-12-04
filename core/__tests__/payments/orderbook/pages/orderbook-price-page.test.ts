import { buildPersistentBookOrderMap } from '../../../../books/swap/book-overlay';
import { applyCommand, createBook } from '../../../../books/swap/core';
import { DEFAULT_SPREAD_DISTRIBUTION, validateSpreadDistribution } from '../../../../books/swap/types';
import { expect, test } from 'bun:test';

import { decodeBuffer, encodeBuffer } from '../../../../node/storage/codec/codec';
import {
  appendBookPricePageOrder,
  BOOK_PRICE_PAGE_CAPACITY,
  BookPageSequenceExhaustedError,
  createBookPricePageTree,
  decodeBookPricePage,
  getBestBookPricePage,
  reduceBookPricePageOrder,
  removeBookPricePageOrder,
} from '../../../../books/swap/pages/page';
import { MAX_BOOK_PRICE_PAGE_SEQUENCE } from '../../../../books/swap/pages/key';

test('price pages preserve price order and FIFO page order without storing price in value', () => {
  let tree = createBookPricePageTree();
  const locations = [];
  for (let index = 0; index < BOOK_PRICE_PAGE_CAPACITY + 1; index += 1) {
    const appended = appendBookPricePageOrder(tree, 25_000n, {
      orderId: `account:offer-${index}`,
      ownerId: 'maker',
      qtyLots: 1n,
      seq: index + 1,
    });
    tree = appended.tree;
    locations.push(appended.location);
  }
  tree = appendBookPricePageOrder(tree, 24_000n, { orderId: 'lower', ownerId: 'maker', qtyLots: 2n, seq: 100 }).tree;
  expect(locations[0]).toEqual({ key: { priceTicks: 25_000n, pageSequence: 0 }, slot: 0 });
  expect(locations.at(-1)).toEqual({ key: { priceTicks: 25_000n, pageSequence: 1 }, slot: 0 });
  expect(getBestBookPricePage(tree, 'lowest')?.[0]).toEqual({ priceTicks: 24_000n, pageSequence: 0 });
  expect(getBestBookPricePage(tree, 'highest')?.[0]).toEqual({ priceTicks: 25_000n, pageSequence: 0 });
  expect('priceTicks' in (tree.get({ priceTicks: 25_000n, pageSequence: 0 }) ?? {})).toBe(false);
});

test('empty exact-price level resets uint16 page sequence to zero', () => {
  let tree = createBookPricePageTree();
  const appended = appendBookPricePageOrder(tree, 7n, { orderId: 'first', ownerId: 'maker', qtyLots: 3n, seq: 1 });
  tree = removeBookPricePageOrder(appended.tree, appended.location, 'first');
  const restarted = appendBookPricePageOrder(tree, 7n, { orderId: 'second', ownerId: 'maker', qtyLots: 4n, seq: 2 });
  expect(restarted.location).toEqual({ key: { priceTicks: 7n, pageSequence: 0 }, slot: 0 });
});

test('a non-empty price keeps its live tail page instead of resurrecting page zero', () => {
  let tree = createBookPricePageTree();
  const locations = [];
  for (let index = 0; index < BOOK_PRICE_PAGE_CAPACITY + 1; index += 1) {
    const appended = appendBookPricePageOrder(tree, 8n, {
      orderId: `order-${index}`, ownerId: 'maker', qtyLots: 1n, seq: index + 1,
    });
    tree = appended.tree;
    locations.push(appended.location);
  }
  for (let index = 0; index < BOOK_PRICE_PAGE_CAPACITY; index += 1) {
    tree = removeBookPricePageOrder(tree, locations[index]!, `order-${index}`);
  }
  const appended = appendBookPricePageOrder(tree, 8n, {
    orderId: 'tail', ownerId: 'maker', qtyLots: 1n, seq: 99,
  });
  expect(appended.location).toEqual({ key: { priceTicks: 8n, pageSequence: 1 }, slot: 1 });
});

test('uint16 page exhaustion rejects loudly without mutating the tree', () => {
  const slots = Array.from({ length: BOOK_PRICE_PAGE_CAPACITY }, (_, index) => ({
    orderId: `order-${index}`, ownerId: 'maker', qtyLots: 1n, seq: index + 1,
  }));
  const tree = createBookPricePageTree().updated(
    { priceTicks: 9n, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE },
    {
      headSlot: 0,
      nextSlot: BOOK_PRICE_PAGE_CAPACITY,
      liveCount: BOOK_PRICE_PAGE_CAPACITY,
      totalQtyLots: BigInt(BOOK_PRICE_PAGE_CAPACITY),
      slots,
    },
  );
  const root = tree.rootHash();
  expect(() => appendBookPricePageOrder(tree, 9n, {
    orderId: 'overflow', ownerId: 'maker', qtyLots: 1n, seq: 99,
  })).toThrow('BOOK_PAGE_SEQUENCE_EXHAUSTED');
  try {
    appendBookPricePageOrder(tree, 9n, { orderId: 'overflow', ownerId: 'maker', qtyLots: 1n, seq: 99 });
  } catch (error) {
    expect(error).toBeInstanceOf(BookPageSequenceExhaustedError);
  }
  expect(tree.rootHash()).toBe(root);
});

test('canonical page capacity stays comfortably below the 10KB record invariant', () => {
  const accountId = `0x${'f'.repeat(64)}`;
  let tree = createBookPricePageTree();
  for (let index = 0; index < BOOK_PRICE_PAGE_CAPACITY; index += 1) {
    const suffix = String(index);
    const offerId = `${'o'.repeat(256 - suffix.length)}${suffix}`;
    tree = appendBookPricePageOrder(tree, 1n, {
      orderId: `${accountId}:${offerId}`,
      ownerId: accountId,
      qtyLots: 10n ** 24n,
      seq: index + 1,
    }).tree;
  }
  const page = tree.get({ priceTicks: 1n, pageSequence: 0 });
  expect(page).toBeDefined();
  expect(encodeBuffer(page).byteLength).toBeLessThan(10_000);
  expect(decodeBookPricePage(decodeBuffer(encodeBuffer(page)))).toEqual(page);
  expect(page!.liveCount).toBe(BOOK_PRICE_PAGE_CAPACITY);
  expect(page!.totalQtyLots).toBe(BigInt(BOOK_PRICE_PAGE_CAPACITY) * 10n ** 24n);
});

test('partial fill updates one page without changing FIFO location', () => {
  const appended = appendBookPricePageOrder(createBookPricePageTree(), 5n, {
    orderId: 'order', ownerId: 'maker', qtyLots: 10n, seq: 1,
  });
  const reduced = reduceBookPricePageOrder(appended.tree, appended.location, 'order', 4n);
  const page = reduced.get(appended.location.key);
  expect(page?.slots[appended.location.slot]?.qtyLots).toBe(4n);
  expect(page?.totalQtyLots).toBe(4n);
  expect(page?.headSlot).toBe(0);
});

test('page entry rejects UTF-8 identifiers that could violate the record bound', () => {
  const tree = createBookPricePageTree();
  expect(() => appendBookPricePageOrder(tree, 1n, {
    orderId: '💥'.repeat(100),
    ownerId: 'maker',
    qtyLots: 1n,
    seq: 1,
  })).toThrow('BOOK_PAGE_ORDER_ID_BYTES_INVALID:400');
  expect(() => appendBookPricePageOrder(tree, 1n, {
    orderId: 'order',
    ownerId: 'x'.repeat(67),
    qtyLots: 1n,
    seq: 1,
  })).toThrow('BOOK_PAGE_OWNER_ID_BYTES_INVALID:67');
});

test('page disk/network decoder rejects drift and inconsistent aggregates', () => {
  const slots = Array(BOOK_PRICE_PAGE_CAPACITY).fill(null);
  slots[0] = { orderId: 'order', ownerId: 'maker', qtyLots: 1n, seq: 1 };
  const valid = { headSlot: 0, nextSlot: 1, liveCount: 1, totalQtyLots: 1n, slots };
  expect(decodeBookPricePage(valid)).toEqual(valid);
  expect(() => decodeBookPricePage({ ...valid, extra: true })).toThrow('BOOK_PAGE_FIELDS');
  expect(() => decodeBookPricePage({ ...valid, totalQtyLots: 2n }))
    .toThrow('BOOK_PAGE_AGGREGATE_INVALID');
});

test('exhausted price pages reject the order and roll back tentative fills', () => {
  const priceTicks = 9n;
  const slots = Array.from({ length: BOOK_PRICE_PAGE_CAPACITY }, (_, index) => ({
    orderId: `pinned-${index}`, ownerId: 'pinned', qtyLots: 1n, seq: index + 1,
  }));
  const bidPages = createBookPricePageTree().updated({ priceTicks, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE }, {
    headSlot: 0, nextSlot: BOOK_PRICE_PAGE_CAPACITY, liveCount: BOOK_PRICE_PAGE_CAPACITY,
    totalQtyLots: BigInt(BOOK_PRICE_PAGE_CAPACITY), slots,
  });
  let book = createBook({ bucketWidthTicks: 1n, maxOrders: 100, stpPolicy: 0 });
  book = applyCommand(book, { kind: 0, ownerId: 'seller', orderId: 'ask', side: 1, tif: 0, postOnly: false, priceTicks: 8n, qtyLots: 1n }).state;
  book = { ...book, bidPages, nextSeq: 100, orders: buildPersistentBookOrderMap([
    ...book.orders,
    ...slots.map((entry, pageSlot) => [entry.orderId, { ...entry, side: 0 as const, priceTicks, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE, pageSlot }] as const),
  ]) };
  const result = applyCommand(book, { kind: 0, ownerId: 'buyer', orderId: 'overflow', side: 0, tif: 0, postOnly: false, priceTicks, qtyLots: 2n });
  expect(result.events).toEqual([{ type: 'REJECT', orderId: 'overflow', ownerId: 'buyer', reason: 'BOOK_PAGE_SEQUENCE_EXHAUSTED' }]);
  expect(result.state.askPages.rootHash()).toBe(book.askPages.rootHash());
  expect(result.state.bidPages.rootHash()).toBe(book.bidPages.rootHash());
  expect(result.state.orders.has('ask')).toBe(true);
  expect(result.state.orders.has('overflow')).toBe(false);
  expect(result.state.nextSeq).toBe(book.nextSeq);
  expect(result.state.tradeCount).toBe(book.tradeCount);
  expect(result.state.eventHash).toBe(book.eventHash);
});

for (const makerBps of [-1, 0.5, NaN, Infinity, 10_001, Number.MAX_SAFE_INTEGER + 1]) {
  test(`spread shares reject invalid basis points: ${makerBps}`, () => {
    expect(validateSpreadDistribution({ ...DEFAULT_SPREAD_DISTRIBUTION, makerBps, takerBps: 10_000 - makerBps })).toBe(false);
  });
}
test('spread shares accept integer endpoints and a complete split', () => {
  expect(validateSpreadDistribution(DEFAULT_SPREAD_DISTRIBUTION)).toBe(true);
  expect(validateSpreadDistribution({ makerBps: 2000, takerBps: 2000, hubBps: 2000, makerReferrerBps: 2000, takerReferrerBps: 2000 })).toBe(true);
});
