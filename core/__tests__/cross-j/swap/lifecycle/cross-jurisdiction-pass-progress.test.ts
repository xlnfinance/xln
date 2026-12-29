import { expect, test } from 'bun:test';
import { createBook, createOrderbookExtState, getBookSideLevels } from '../../../../books/swap';
import { replaceOrderbookPair } from '../../../../books/swap/order-index';
import { normalizeSwapOfferForOrderbook, swapKey } from '../../../../books/swap/swap-execution';
import { admitOrderbookOfferForMatching } from '../../../../entity/consensus/account/orderbook-admission';
import { processOrderbookSwaps } from '../../../../entity/tx/handlers/account/orderbook';
import { applyCrossJurisdictionOrderbookFills } from '../../../../entity/tx/handlers/cross-j/fill';
import type { EntityInput } from '../../../../entity/types';
import { buildPreparedCrossJurisdictionRoute, deriveCanonicalCrossJurisdictionMarket } from '../../../../extensions/cross-j';
import { crossJurisdictionRouteOffer } from '../../../../extensions/cross-j/orderbook';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { addr, entity, jref, makeJurisdiction, makeState } from '../../../helpers/cross-j';
import { catalogTokenRegistry } from '../../../helpers/j-replica';

const local = makeJurisdiction('Local', 31337, '11', '12');
const remote = makeJurisdiction('Remote', 31338, '21', '22');
const hub = entity('a1');
const sibling = entity('a2');
const signer = addr('b1');
const otherSigner = addr('b2');
// A third of the original order lands exactly on a uint16 step.
const unit = 65_535n;

const order = (orderId: string, user: string, ask: boolean, amount: bigint, target = amount): CrossJurisdictionSwapRoute => ({
  ...buildPreparedCrossJurisdictionRoute({
    orderId,
    sourceHubSignerId: ask ? signer : otherSigner,
    targetHubSignerId: ask ? otherSigner : signer,
    source: {
      entityId: user, counterpartyEntityId: ask ? hub : sibling,
      jurisdiction: jref(ask ? local : remote), tokenId: 1, amount,
    },
    target: {
      entityId: ask ? sibling : hub, counterpartyEntityId: user,
      jurisdiction: jref(ask ? remote : local), tokenId: 1, amount: target,
    },
    status: 'resting',
    createdAt: 1_000,
    updatedAt: 1_000,
  }, { runtimeSeed: 'cross-j-pass-progress', now: 1_000 }),
  status: 'resting',
});

const venue = (maker: CrossJurisdictionSwapRoute, maxOrders: number) => {
  const state = makeState(hub, signer, local, entity('11'));
  const ext = createOrderbookExtState({
    entityId: hub, name: 'Hub', referenceTokenId: 1, minTradeSize: 0n,
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  });
  state.orderbookExt = ext;
  const { venueId } = deriveCanonicalCrossJurisdictionMarket(maker);
  replaceOrderbookPair(ext, venueId, createBook({ bucketWidthTicks: 1n, maxOrders, stpPolicy: 1 }));
  const submit = (routes: CrossJurisdictionSwapRoute[]) => {
    const offers = routes.map(route => {
      state.crossJurisdictionSwaps!.set(route.orderId, { ...route });
      const offer = normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId);
      return admitOrderbookOfferForMatching(state, offer)!;
    });
    const result = processOrderbookSwaps(state, offers, { tokenRegistry: catalogTokenRegistry });
    expect(result.accountTxs).toHaveLength(0);
    for (const { pairId, book } of result.bookUpdates) replaceOrderbookPair(ext, pairId, book);
    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFills(state, result.crossJurisdictionFills, outputs, []);
    return outputs.flatMap(output => output.entityTxs ?? []);
  };
  expect(submit([maker])).toHaveLength(0);
  return { readBook: () => ext.books.get(venueId)!, routes: state.crossJurisdictionSwaps!, submit };
};

const trade = (makerAmount: bigint, firstAmount: bigint, maxOrders: number) => {
  const { readBook, routes, submit } = venue(order('maker', entity('11'), true, makerAmount), maxOrders);
  const first = order('first', entity('22'), false, firstAmount);
  const second = order('second', entity('33'), false, unit);
  // Sorting gives first priority. A duplicate admission must not buy a second time.
  const outputs = submit([second, first, first]);
  return { book: readBook(), routes, outputs };
};

for (const slots of [1, 4]) {
  test(`two bids in one pass can both trade the same open ask with ${slots} book slots`, () => {
    const { routes, outputs, book } = trade(3n * unit, unit, slots);
    expect(routes.get('maker')).toMatchObject({
      status: 'partially_filled', executionSourceAmount: 2n * unit, executionTargetAmount: 2n * unit,
    });
    expect(getBookSideLevels(book, 0)).toEqual([]);
    expect(getBookSideLevels(book, 1)).toMatchObject([{ qtyLots: unit }]);
    expect(outputs).toMatchObject(['first', 'second'].map(orderId => ({
      type: 'crossJurisdictionFillNotice',
      data: { orderId, fillSeq: 1, cumulativeExecutionTargetAmount: unit, cancelRemainder: false },
    })));
  });
}

test('the earlier partially filled bid keeps FIFO priority over a later resting bid', () => {
  const { book } = trade(unit, 3n * unit, 2);
  expect(getBookSideLevels(book, 0)[0]?.orderIds).toEqual([
    swapKey(entity('22'), 'first'), swapKey(entity('33'), 'second'),
  ]);
});

test('a full book cancels a bid atomically when only its canonical remainder requires a slot', () => {
  const { readBook, routes, submit } = venue(order('maker', entity('11'), true, 30_000n, 15_000n), 1);
  // At 0.6 only multiples of five execute. The ask at 0.5 takes 20,004 of 20,005 offered lots.
  // The preview leaves one raw lot, but the signed target has five left and the quote still covers three.
  const rounded = order('rounded', entity('22'), false, 12_006n, 20_009n);
  const outputs = submit([rounded]);
  expect(outputs).toMatchObject([{
    type: 'crossJurisdictionFillNotice',
    data: { orderId: 'rounded', fillSeq: 0, cumulativeExecutionTargetAmount: 0n, cancelRemainder: true },
  }]);
  expect(routes.get('maker')?.status).toBe('resting');
  expect(getBookSideLevels(readBook(), 1)).toMatchObject([{ qtyLots: 30_000n }]);
  expect(getBookSideLevels(readBook(), 0)).toEqual([]);
});

// The signed base target caps the buyer even if a better ask leaves enough quote to buy another lot.
test('a resting bid leaves no bid after receiving all five lots at a better price', () => {
  const { readBook, submit } = venue(order('bid', entity('11'), false, 1_000n, 5n), 4);
  const fills = submit([order('ask', entity('22'), true, 6n, 900n)]);
  expect(fills).toMatchObject([{
    type: 'crossJurisdictionFillNotice',
    data: { orderId: 'bid', cumulativeExecutionSourceAmount: 750n, cumulativeExecutionTargetAmount: 5n },
  }]);
  expect(getBookSideLevels(readBook(), 0)).toEqual([]);
  expect(getBookSideLevels(readBook(), 1)).toMatchObject([{ qtyLots: 1n }]);
});

test('a better price for a five-lot bid leaves the second ask untouched', () => {
  const { readBook, submit } = venue(order('first', entity('11'), true, 5n, 750n), 4);
  expect(submit([order('second', entity('22'), true, 2n, 300n)])).toEqual([]);
  const fills = submit([order('bid', entity('33'), false, 1_000n, 5n)]);
  expect(fills).toMatchObject([
    { type: 'requestCrossJurisdictionClear', data: { orderId: 'first', cancelRemainder: false } },
    {
      type: 'crossJurisdictionFillNotice',
      data: { orderId: 'bid', cumulativeExecutionSourceAmount: 750n, cumulativeExecutionTargetAmount: 5n },
    },
  ]);
  expect(getBookSideLevels(readBook(), 0)).toEqual([]);
  expect(getBookSideLevels(readBook(), 1)).toMatchObject([{
    orderIds: [swapKey(entity('22'), 'second')], qtyLots: 2n,
  }]);
});
