import { handleRemoveCrossJurisdictionBookOrderEntityTx } from '../../../entity/tx/handlers/cross-j/book-order';
import { expect, test } from 'bun:test';
import { hasCrossJurisdictionBookOrder } from '../../../books/swap/cross-j';
import {
  assertRuntimeOutputAuthorization,
  buildEntityTransactionProposalAction,
  isCollectiveEntityActionTx,
} from '../../../entity/auth/authorization';
import { cancelHook } from '../../../entity/scheduler';
import { handleRequestCrossJurisdictionClearEntityTx } from '../../../entity/tx/handlers/cross-j/clear';
import { storeCrossJurisdictionRoute } from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../entity/tx/handlers/cross-j/sweep';
import { buildCrossJurisdictionPullBinding } from '../../../extensions/cross-j';
import { crossJOpeningEnd } from '../../../extensions/cross-j/deadlines';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { selectMatchedCrossJAccountInputPairs } from '../../../runtime/delivery/topology/entity-routing';
import type { RoutedEntityInput } from '../../../runtime/types';
import { getTestAccountForWrite, putTestCrossPull } from '../../helpers/cross-j';
import {
  CREATED_AT,
  DAY,
  SEC,
  buildFixture,
  expectReject,
  installCrossJBook,
  optionsFor,
} from './cross-j-order-fixture';

test('a sibling refusal closes unfilled Pulls but preserves an active partial fill', async () => {
  // The source hub owns the book and has locked the unfilled order.
  const f1 = buildFixture('empty-source-order');
  const r1 = f1.resting('early-src');
  expect(crossJurisdictionBookOwnerRef(r1)).toBe(f1.sourceHubId);
  storeCrossJurisdictionRoute(f1.sourceHub, r1);
  putTestCrossPull(getTestAccountForWrite(f1.sourceHub, f1.sourceUserId), r1, 'source');
  installCrossJBook(f1.sourceHub, r1);
  expect(hasCrossJurisdictionBookOrder(f1.sourceHub, r1)).toBe(true);

  const res1 = await handleRequestCrossJurisdictionClearEntityTx(f1.sourceHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-src', openingRefusal: 'above-limit' },
  }, f1.env, optionsFor(f1.env, f1.sourceHub, true));
  expect(hasCrossJurisdictionBookOrder(res1.newState, r1)).toBe(false);
  expect(res1.newState.crossJurisdictionSwaps?.get('early-src')?.status).toBe('cancelled');
  expect(res1.newState.crossJurisdictionSwaps?.get('early-src')?.openingRefusal).toBe('above-limit');
  expect(res1.accountTxs).toHaveLength(1);
  expect(res1.accountTxs![0]!.tx).toMatchObject({
    type: 'cross_pull_close',
    data: { pullId: r1.sourcePull!.pullId, binary: '0x' },
  });

  // A partial fill on an active Account waits for the normal close.
  const f2 = buildFixture('filled-source-order');
  const r2 = {
    ...f2.resting('early-src-fill'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 16_384,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  storeCrossJurisdictionRoute(f2.sourceHub, r2);
  putTestCrossPull(getTestAccountForWrite(f2.sourceHub, f2.sourceUserId), r2, 'source');
  installCrossJBook(f2.sourceHub, r2);
  const res2 = await handleRequestCrossJurisdictionClearEntityTx(f2.sourceHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-src-fill', openingRefusal: 'above-limit' },
  }, f2.env, optionsFor(f2.env, f2.sourceHub, true));
  expect(hasCrossJurisdictionBookOrder(res2.newState, r2)).toBe(true);
  expect(res2.newState.crossJurisdictionSwaps?.get('early-src-fill')?.status).toBe('partially_filled');
  expect(res2.newState.crossJurisdictionSwaps?.get('early-src-fill')?.cumulativeFillRatio).toBe(16_384);
  expect(res2.outputs).toEqual([]);
  expect(res2.accountTxs).toBeUndefined();

  const clear = await handleRequestCrossJurisdictionClearEntityTx(res2.newState, {
    type: 'requestCrossJurisdictionClear', data: { orderId: r2.orderId, cancelRemainder: true },
  }, f2.env, optionsFor(f2.env, res2.newState, true));
  expect(hasCrossJurisdictionBookOrder(clear.newState, r2)).toBe(false);
  expect(clear.newState.crossJurisdictionSwaps?.get(r2.orderId)?.status).toBe('clear_requested');
  expect(clear.outputs).toHaveLength(1);

  // An open dispute still has time for a reveal.
  const f2d = buildFixture('disputed-source-order');
  const r2d = {
    ...f2d.resting('early-src-fill-d'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 16_384,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  storeCrossJurisdictionRoute(f2d.sourceHub, r2d);
  const srcAccD = getTestAccountForWrite(f2d.sourceHub, f2d.sourceUserId);
  putTestCrossPull(srcAccD, r2d, 'source');
  srcAccD.status = 'disputed';
  srcAccD.activeDispute = { disputeStartTimestamp: Math.floor(CREATED_AT / SEC) } as never;
  installCrossJBook(f2d.sourceHub, r2d);
  const res2d = await handleRequestCrossJurisdictionClearEntityTx(f2d.sourceHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-src-fill-d', openingRefusal: 'above-limit' },
  }, f2d.env, optionsFor(f2d.env, f2d.sourceHub, true));
  expect(hasCrossJurisdictionBookOrder(res2d.newState, r2d)).toBe(false);
  expect(res2d.newState.crossJurisdictionSwaps?.get('early-src-fill-d')?.status).toBe('clear_requested');
  expect(res2d.outputs).toHaveLength(1);
  expect(res2d.accountTxs).toBeUndefined();

  // The target hub can close an unfilled Pull for zero.
  const f3 = buildFixture('target-lock');
  const r3 = f3.resting('early-tgt');
  storeCrossJurisdictionRoute(f3.targetHub, r3);
  putTestCrossPull(getTestAccountForWrite(f3.targetHub, f3.targetUserId), r3, 'target');
  const res3 = await handleRequestCrossJurisdictionClearEntityTx(f3.targetHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-tgt', openingRefusal: 'too-late' },
  }, f3.env, optionsFor(f3.env, f3.targetHub, true));
  expect(res3.newState.crossJurisdictionSwaps?.get('early-tgt')?.status).toBe('cancelled');
  expect(res3.newState.crossJurisdictionSwaps?.get('early-tgt')?.openingRefusal).toBe('too-late');
  expect(res3.outputs).toEqual([]);
  expect(res3.accountTxs).toHaveLength(1);
  expect(res3.accountTxs![0]!.tx).toMatchObject({
    type: 'cross_pull_close',
    data: { pullId: r3.targetPull!.pullId, binary: '0x' },
  });

  // The target hub must preserve a partial fill.
  const f4 = buildFixture('filled-target-order');
  const r4 = {
    ...f4.resting('early-tgt-fill'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 16_384,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  storeCrossJurisdictionRoute(f4.targetHub, r4);
  putTestCrossPull(getTestAccountForWrite(f4.targetHub, f4.targetUserId), r4, 'target');
  const res4 = await handleRequestCrossJurisdictionClearEntityTx(f4.targetHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-tgt-fill', openingRefusal: 'too-late' },
  }, f4.env, optionsFor(f4.env, f4.targetHub, true));
  expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.status).toBe('partially_filled');
  expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.openingRefusal).toBeUndefined();
  expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.cumulativeFillRatio).toBe(16_384);
  expect(res4.accountTxs).toBeUndefined();
  expect(res4.outputs).toEqual([]);

});

test('a late refusal leaves a partially filled target order tradable until removal reports its final amounts', async () => {
  const f4 = buildFixture('filled-target-order', { sourceChainId: 8453, targetChainId: 1 });
  const r4 = {
    ...f4.resting('early-tgt-fill'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 16_384,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  storeCrossJurisdictionRoute(f4.targetHub, r4);
  putTestCrossPull(getTestAccountForWrite(f4.targetHub, f4.targetUserId), r4, 'target');
  expect(crossJurisdictionBookOwnerRef(r4)).toBe(f4.targetHubId);
  installCrossJBook(f4.targetHub, r4);
  const res4 = await handleRequestCrossJurisdictionClearEntityTx(f4.targetHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-tgt-fill', openingRefusal: 'too-late' },
  }, f4.env, optionsFor(f4.env, f4.targetHub, true));
  expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.status).toBe('partially_filled');
  expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.openingRefusal).toBeUndefined();
  expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.cumulativeFillRatio).toBe(16_384);
  expect(res4.accountTxs).toBeUndefined();
  expect(res4.outputs).toEqual([]);
  expect(hasCrossJurisdictionBookOrder(res4.newState, r4)).toBe(true);

  const removed = await handleRemoveCrossJurisdictionBookOrderEntityTx(res4.newState, {
    type: 'removeCrossJurisdictionBookOrder', data: { orderId: r4.orderId },
  }, f4.env, optionsFor(f4.env, res4.newState, true));
  expect(hasCrossJurisdictionBookOrder(removed.newState, r4)).toBe(false);
  expect(removed.outputs).toMatchObject([{
    entityId: f4.sourceHubId,
    entityTxs: [{
      type: 'crossJurisdictionFillNotice',
      data: {
        orderId: r4.orderId, fillSeq: 1, cancelRemainder: true,
        cumulativeExecutionSourceAmount: 250_000_000n, cumulativeExecutionTargetAmount: 225_000_000n,
      },
    }],
  }]);
});

test('a disputed target book reports final amounts once when a late refusal removes its partial order', async () => {
  const f4 = buildFixture('disputed-target-order', { sourceChainId: 8453, targetChainId: 1 });
  const r4 = {
    ...f4.resting('early-tgt-fill'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 16_384,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  storeCrossJurisdictionRoute(f4.targetHub, r4);
  putTestCrossPull(getTestAccountForWrite(f4.targetHub, f4.targetUserId), r4, 'target');
  expect(crossJurisdictionBookOwnerRef(r4)).toBe(f4.targetHubId);
  installCrossJBook(f4.targetHub, r4);
  const account = getTestAccountForWrite(f4.targetHub, f4.targetUserId);
  account.status = 'disputed';
  const clear = {
    type: 'requestCrossJurisdictionClear' as const,
    data: { orderId: r4.orderId, openingRefusal: 'too-late' as const },
  };
  const removed = await handleRequestCrossJurisdictionClearEntityTx(
    f4.targetHub, clear, f4.env, optionsFor(f4.env, f4.targetHub, true),
  );
  expect(hasCrossJurisdictionBookOrder(removed.newState, r4)).toBe(false);
  expect(removed.outputs).toMatchObject([{
    entityId: f4.sourceHubId,
    entityTxs: [{
      type: 'crossJurisdictionFillNotice',
      data: {
        orderId: r4.orderId, fillSeq: 1, cancelRemainder: true,
        cumulativeExecutionSourceAmount: 250_000_000n, cumulativeExecutionTargetAmount: 225_000_000n,
      },
    }],
  }]);
  expect(removed.newState.crossJurisdictionSwaps?.get(r4.orderId)?.status).toBe('clear_requested');
  const repeated = await handleRequestCrossJurisdictionClearEntityTx(
    removed.newState, clear, f4.env, optionsFor(f4.env, removed.newState, true),
  );
  expect(repeated.outputs).toEqual([]);
});

test('a sibling refusal permits an unpaired target close only when the source Pull is absent', async () => {
  const f = buildFixture('auth-and-routing');
  const route = f.resting('ord-auth');
  storeCrossJurisdictionRoute(f.targetHub, route);
  storeCrossJurisdictionRoute(f.targetUser, { ...route, status: 'cancelled', openingRefusal: 'too-late' });

  const forgedClear = {
    type: 'requestCrossJurisdictionClear' as const,
    data: { orderId: 'ord-auth', openingRefusal: 'too-late' as const },
  };
  expect(isCollectiveEntityActionTx(forgedClear)).toBe(false);
  expect(() => buildEntityTransactionProposalAction([forgedClear])).toThrow('ENTITY_COLLECTIVE_ACTION_TX_FORBIDDEN:requestCrossJurisdictionClear');
  expect(() => assertRuntimeOutputAuthorization(
    f.targetHubId, f.targetHubSigner, f.targetHubId, [forgedClear], f.targetHub,
  )).toThrow('RUNTIME_OUTPUT_SELF_FORBIDDEN:');
  await expectReject(() => handleRequestCrossJurisdictionClearEntityTx(
    f.targetHub, forgedClear, f.env, optionsFor(f.env, f.targetHub),
  ), 'CROSS_J_OPENING_REFUSAL_RUNTIME_OUTPUT_REQUIRED');

  // The target close can travel alone only while the source user has no matching Pull.
  const targetCloseInput: RoutedEntityInput = {
    entityId: f.targetUserId,
    signerId: f.targetSigner,
    entityTxs: [{
      type: 'accountInput',
      data: {
        fromEntityId: f.targetHubId,
        toEntityId: f.targetUserId,
        kind: 'ack_frame',
        openingRefusal: 'too-late',
        proposal: {
          frame: {
            height: 1,
            timestamp: CREATED_AT,
            jHeight: 0,
            accountTxs: [{
              type: 'cross_pull_close',
              data: {
                pullId: route.targetPull!.pullId,
                crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
                binary: '0x',
              },
            }],
            prevFrameHash: `0x${'00'.repeat(32)}`,
            accountStateRoot: `0x${'00'.repeat(32)}`,
            stateHash: `0x${'11'.repeat(32)}`,
          },
          hanko: '0x',
        },
      } as never,
    }],
  };
  const safe = selectMatchedCrossJAccountInputPairs(f.env, [targetCloseInput]);
  expect(safe.rejectedLegs).toEqual([]);
  expect(safe.inputs).toHaveLength(1);

  putTestCrossPull(getTestAccountForWrite(f.sourceUser, f.sourceHubId), route, 'source');
  const blocked = selectMatchedCrossJAccountInputPairs(f.env, [targetCloseInput]);
  expect(blocked.rejectedLegs).toHaveLength(1);

  // The target hub has a resting order but no Pull. The sweep clears both the book and the route.
  const fBook = buildFixture('unanswered-book', { sourceChainId: 8453, targetChainId: 1 });
  const bookRoute = fBook.resting('book-unanswered');
  expect(crossJurisdictionBookOwnerRef(bookRoute)).toBe(fBook.targetHubId);
  storeCrossJurisdictionRoute(fBook.targetHub, bookRoute);
  installCrossJBook(fBook.targetHub, bookRoute);
  expect(hasCrossJurisdictionBookOrder(fBook.targetHub, bookRoute)).toBe(true);
  const after = crossJOpeningEnd(bookRoute) + DAY;
  fBook.targetHub.timestamp = after;
  fBook.env.state.timestamp = after;
  cancelHook(fBook.targetHub.crontabState!, 'cross-j-route:book-unanswered');
  await handleOrderbookSweepCrossJurisdictionEntityTx(fBook.targetHub, {
    type: 'orderbookSweepCrossJurisdiction',
    data: { orderId: 'book-unanswered' },
  }, fBook.env, optionsFor(fBook.env, fBook.targetHub));
  expect(hasCrossJurisdictionBookOrder(fBook.targetHub, bookRoute)).toBe(false);
  expect(fBook.targetHub.crossJurisdictionSwaps?.has('book-unanswered')).toBe(false);
});

test('a disputed source waits for the target book to close before revealing its partial fill', async () => {
  const f2t = buildFixture('source-filled-disputed-target-book', { sourceChainId: 8453, targetChainId: 1 });
  const r2t = {
    ...f2t.resting('early-src-fill-t'),
    status: 'partially_filled' as const,
    fillSeq: 1,
    cumulativeFillRatio: 16_384,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  expect(crossJurisdictionBookOwnerRef(r2t)).toBe(f2t.targetHubId);
  storeCrossJurisdictionRoute(f2t.sourceHub, r2t);
  const srcAccT = getTestAccountForWrite(f2t.sourceHub, f2t.sourceUserId);
  putTestCrossPull(srcAccT, r2t, 'source');
  srcAccT.status = 'disputed';
  srcAccT.activeDispute = { disputeStartTimestamp: Math.floor(CREATED_AT / SEC) } as never;
  const res2t = await handleRequestCrossJurisdictionClearEntityTx(f2t.sourceHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-src-fill-t', openingRefusal: 'above-limit' },
  }, f2t.env, optionsFor(f2t.env, f2t.sourceHub, true));
  expect(res2t.newState.crossJurisdictionSwaps?.get('early-src-fill-t')?.status).toBe('partially_filled');
  expect(res2t.outputs).toHaveLength(1);
  expect(res2t.outputs[0]).toMatchObject({
    entityId: f2t.targetHubId,
    entityTxs: [{ type: 'removeCrossJurisdictionBookOrder', data: { orderId: 'early-src-fill-t' } }],
  });
  expect(res2t.accountTxs).toBeUndefined();
});

test('a target book owner notifies the source when it cancels an unfilled order', async () => {
  const f3b = buildFixture('target-book-refusal', { sourceChainId: 8453, targetChainId: 1 });
  const r3b = f3b.resting('early-tgt-book');
  expect(crossJurisdictionBookOwnerRef(r3b)).toBe(f3b.targetHubId);
  storeCrossJurisdictionRoute(f3b.targetHub, r3b);
  putTestCrossPull(getTestAccountForWrite(f3b.targetHub, f3b.targetUserId), r3b, 'target');
  installCrossJBook(f3b.targetHub, r3b);
  const res3b = await handleRequestCrossJurisdictionClearEntityTx(f3b.targetHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'early-tgt-book', openingRefusal: 'too-late' },
  }, f3b.env, optionsFor(f3b.env, f3b.targetHub, true));
  expect(hasCrossJurisdictionBookOrder(res3b.newState, r3b)).toBe(false);
  expect(res3b.newState.crossJurisdictionSwaps?.get('early-tgt-book')?.status).toBe('cancelled');
  expect(res3b.newState.crossJurisdictionSwaps?.get('early-tgt-book')?.openingRefusal).toBe('too-late');
  expect(res3b.accountTxs).toHaveLength(1);
  expect(res3b.accountTxs![0]!.tx).toMatchObject({
    type: 'cross_pull_close',
    data: { pullId: r3b.targetPull!.pullId, binary: '0x' },
  });
  expect(res3b.outputs).toHaveLength(1);
  expect(res3b.outputs[0]).toMatchObject({
    entityId: f3b.sourceHubId,
    entityTxs: [{
      type: 'crossJurisdictionFillNotice',
      data: { orderId: 'early-tgt-book', fillSeq: 0, cancelRemainder: true },
    }],
  });
});
