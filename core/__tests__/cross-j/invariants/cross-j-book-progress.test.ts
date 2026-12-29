import { expect, test } from 'bun:test';
import { getBookOrder } from '../../../books/swap';
import { cancelHook } from '../../../entity/scheduler';
import {
  buildCrossMarketOfferFromBookOrder,
  crossMarketOfferLots,
} from '../../../entity/tx/handlers/account/orderbook/helpers';
import { handleRemoveCrossJurisdictionBookOrderEntityTx } from '../../../entity/tx/handlers/cross-j/book-order';
import { applyCrossJurisdictionOrderbookFills } from '../../../entity/tx/handlers/cross-j/fill';
import {
  isUnansweredHubOpening,
  storeCrossJurisdictionRoute,
} from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../entity/tx/handlers/cross-j/sweep';
import type { EntityOutput } from '../../../entity/types';
import { crossJOpeningEnd } from '../../../extensions/cross-j/deadlines';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { DAY, buildFixture, installCrossJBook, optionsFor } from './cross-j-order-fixture';

test('the target hub keeps a partial fill through the sweep until book removal is acknowledged', async () => {
  const f = buildFixture('sweep-partial-fill', { sourceChainId: 8453, targetChainId: 1 });
  const route = {
    ...f.resting('tgt-book'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 10_000,
  };
  expect(crossJurisdictionBookOwnerRef(route)).toBe(f.targetHubId);
  storeCrossJurisdictionRoute(f.targetHub, route);

  expect(isUnansweredHubOpening(f.targetHub, route)).toBe(false);

  const after = crossJOpeningEnd(route) + DAY;
  f.targetHub.timestamp = after;
  f.env.state.timestamp = after;
  cancelHook(f.targetHub.crontabState!, 'cross-j-route:tgt-book');
  await handleOrderbookSweepCrossJurisdictionEntityTx(f.targetHub, {
    type: 'orderbookSweepCrossJurisdiction',
    data: { orderId: 'tgt-book' },
  }, f.env, optionsFor(f.env, f.targetHub));
  expect(f.targetHub.crossJurisdictionSwaps?.has('tgt-book')).toBe(true);

  const removed = await handleRemoveCrossJurisdictionBookOrderEntityTx(f.targetHub, {
    type: 'removeCrossJurisdictionBookOrder',
    data: { orderId: 'tgt-book' },
  }, f.env, optionsFor(f.env, f.targetHub));
  expect(removed.outputs).toHaveLength(1);
});

test('two partial fills send both cumulative totals in order and leave one book entry', () => {
  const f = buildFixture('two-partial-fills', { sourceChainId: 8453, targetChainId: 1 });
  const route = f.resting('dup-fill');
  storeCrossJurisdictionRoute(f.targetHub, route);
  installCrossJBook(f.targetHub, route);
  const outputs: EntityOutput[] = [];
  const accountId = route.source.entityId;
  const orderId = `${accountId}:${route.orderId}`;
  expect(() => applyCrossJurisdictionOrderbookFills(f.targetHub, [
    {
      accountId, orderId, offerId: 'dup-fill',
      route,
      fillSeq: 1,
      executionSourceAmount: 100_000_000n,
      executionTargetAmount: 90_000_000n,
      cancelRemainder: false,
    },
    {
      accountId, orderId, offerId: 'dup-fill',
      route,
      fillSeq: 2,
      executionSourceAmount: 200_000_000n,
      executionTargetAmount: 180_000_000n,
      cancelRemainder: false,
    },
  ], outputs, [])).not.toThrow();
  const notice = (fillSeq: number, cumulativeExecutionSourceAmount: bigint, cumulativeExecutionTargetAmount: bigint) => ({
    type: 'crossJurisdictionFillNotice',
    data: { orderId: route.orderId, fillSeq, cumulativeExecutionSourceAmount, cumulativeExecutionTargetAmount, cancelRemainder: false },
  });
  expect(outputs.map(output => output.entityId)).toEqual([f.sourceHubId, f.sourceHubId]);
  expect(outputs.flatMap(output => output.entityTxs ?? [])).toEqual([
    notice(1, 100_000_000n, 90_000_000n),
    notice(2, 300_000_000n, 270_000_000n),
  ]);
  const remainder = buildCrossMarketOfferFromBookOrder(f.targetHub, orderId)!;
  const book = f.targetHub.orderbookExt!.books.get(remainder.pairId)!;
  expect(book.orders.size).toBe(1);
  expect(getBookOrder(book, orderId)?.qtyLots).toBe(crossMarketOfferLots(remainder));
});
