import { expect, test } from 'bun:test';
import {
  applyCommand,
  createBook,
  createOrderbookExtState,
  DEFAULT_SPREAD_DISTRIBUTION,
  rebuildOrderbookPairIndex,
  replaceOrderbookPair,
  type BookState,
} from '../../books/swap';
import { commitEntityOrderbookCandidate, createEntityOrderbookCandidate } from '../../entity/state/candidate-map';

test('publishing the top book overlay indexes additions and cancellations in the layers below', () => {
  const ownerId = `0x${'11'.repeat(32)}`;
  const pair = '1/2';
  const place = (book: BookState, orderId: string) => applyCommand(book, {
    kind: 0, ownerId, orderId, side: 1, tif: 0, postOnly: false, priceTicks: 10n, qtyLots: 1n,
  }).state;
  const ext = createOrderbookExtState({
    entityId: ownerId, name: 'Hub', spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
    referenceTokenId: 1, usdQuoteAuthorityEntityId: ownerId, minTradeSize: 0n,
  });
  replaceOrderbookPair(ext, pair, createBook({ bucketWidthTicks: 1n, maxOrders: 4, stpPolicy: 1 }));
  const candidate = createEntityOrderbookCandidate(ext);
  const first = place(ext.books.get(pair)!, 'old');
  replaceOrderbookPair(candidate, pair, first);
  expect(candidate.orderPairs.get('old')).toEqual([pair]);

  // Each command forks the prior book. Publish only after the last command.
  const middle = place(first, 'middle');
  const cancelled = applyCommand(middle, { kind: 1, ownerId, orderId: 'old' }).state;
  replaceOrderbookPair(candidate, pair, place(cancelled, 'last'));
  const committed = commitEntityOrderbookCandidate(candidate);

  expect([...committed.orderPairs.keys()].sort()).toEqual(['last', 'middle']);
  expect(new Map(committed.orderPairs)).toEqual(rebuildOrderbookPairIndex({ ...committed }));
  expect(ext.books.get(pair)!.orders.size).toBe(0);
  expect(ext.orderPairs.size).toBe(0);
});
