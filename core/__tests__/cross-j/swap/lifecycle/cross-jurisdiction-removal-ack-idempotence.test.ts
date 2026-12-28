import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect, test } from 'bun:test';

import {
  createBook,
  createOrderbookExtState,
  crossJurisdictionExecutableQtyLotsForDimensions,
  getBookOrders,
  replaceOrderbookPair,
} from '../../../../books/swap';
import { hasCrossJurisdictionBookOrder, materializeCrossJurisdictionBookRemainder } from '../../../../books/swap/cross-j';
import { computeCanonicalEntityConsensusStateHashCold } from '../../../../entity/consensus/state-root';
import { applyCommittedCrossJurisdictionAccountTxFollowup } from '../../../../entity/tx/handlers/account-cross-j-followups';
import { handleCrossJurisdictionFillNoticeEntityTx } from '../../../../entity/tx/handlers/cross-j/fill';
import { handleRemoveCrossJurisdictionBookOrderEntityTx } from '../../../../entity/tx/handlers/cross-j/book-order';
import { applyEntityTx } from '../../../../entity/tx/apply';
import { buildCrossMarketOfferFromBookOrder } from '../../../../entity/tx/handlers/account/orderbook/helpers';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { createDefaultDelta } from '../../../../account/state/delta';
import {
  buildCrossJurisdictionPullBinding,
  buildPreparedCrossJurisdictionRoute,
  isCrossJurisdictionTerminalStatus,
} from '../../../../extensions/cross-j';
import type { EntityInput, EntityState } from '../../../../entity/types';
import { createEmptyEnv } from '../../../../runtime';
import type { AccountTx } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../../types/entity-tx';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../../helpers/entity-frame';
import { catalogTokenRegistry, createTestJReplica } from '../../../helpers/j-replica';
import {
  addr,
  entity,
  getTestAccountForWrite,
  jref,
  makeJurisdiction,
  makeState,
  putTestAccountDelta,
  putTestAccountPull,
  putTestCrossPull,
} from '../../../helpers/cross-j';

const NOW = 10_000;
const sourceUser = entity('a1');
const sourceHub = entity('a2');
const targetHub = entity('a3');
const targetUser = entity('a4');
const sourceHubSigner = addr('b2');
const targetHubSigner = addr('b3');
// The lower chain ID owns the book. These tests require a remote book on Target.
const sourceJ = makeJurisdiction('Source', 8453, '11', '12');
const targetJ = makeJurisdiction('Target', 1, '21', '22');

const preparedRoute = (runtimeSeed: string, overrides: Partial<CrossJurisdictionSwapRoute> = {}): CrossJurisdictionSwapRoute => ({
  ...buildPreparedCrossJurisdictionRoute({
    orderId: 'late-removal-ack',
    sourceHubSignerId: sourceHubSigner,
    targetHubSignerId: targetHubSigner,
    source: {
      jurisdiction: jref(sourceJ), entityId: sourceUser,
      counterpartyEntityId: sourceHub, tokenId: 1, amount: 1_000n,
    },
    target: {
      jurisdiction: jref(targetJ), entityId: targetHub,
      counterpartyEntityId: targetUser, tokenId: 1, amount: 900n,
    },
    status: 'resting', createdAt: NOW, updatedAt: NOW,
    ...overrides,
  }, { runtimeSeed, now: NOW }),
  status: 'resting',
});

const removeOrder = (book: EntityState, orderId: string) => handleRemoveCrossJurisdictionBookOrderEntityTx(createEntityFrameCandidateState(book), {
  type: 'removeCrossJurisdictionBookOrder',
  data: { orderId },
}, {} as never, { storageChanges: [] });

const finalNotice = (outputs: EntityInput[]) => {
  const ack = outputs.flatMap(output => output.entityTxs ?? [])[0];
  if (ack?.type !== 'crossJurisdictionFillNotice' || !ack.data.cancelRemainder) throw new Error('TEST_REMOVAL_ACK_MISSING');
  return ack;
};

test('remote removal ack after close/retirement is an exact idempotent no-op', async () => {
  const env = createEmptyEnv('late-removal-ack');
  env.state.timestamp = NOW;
  const route = preparedRoute(env.runtimeSeed ?? 'late-removal-ack');

  const remoteBook = makeState(targetHub, targetHubSigner, targetJ, targetUser);
  remoteBook.timestamp = NOW;
  remoteBook.crossJurisdictionSwaps?.set(route.orderId, route);
  const removal = removeOrder(remoteBook, route.orderId);
  const ack = finalNotice(removal.outputs);

  const sourceState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
  sourceState.timestamp = NOW;
  const clearingRoute: CrossJurisdictionSwapRoute = {
    ...route,
    status: 'clearing',
  };
  sourceState.crossJurisdictionSwaps?.set(route.orderId, clearingRoute);
  const account = getTestAccountForWrite(sourceState, sourceUser);
  const sourcePull = route.sourcePull;
  if (!sourcePull) throw new Error('TEST_SOURCE_PULL_MISSING');
  const delta = { ...(account.state.deltas.get(sourcePull.tokenId) ?? createDefaultDelta(sourcePull.tokenId)) };
  const held = sourcePull.signedAmount < 0n ? -sourcePull.signedAmount : sourcePull.signedAmount;
  if (sourcePull.signedAmount > 0n) delta.rightHold = held;
  else delta.leftHold = held;
  putTestAccountDelta(account, delta);
  putTestAccountPull(account, sourcePull.pullId, {
    ...sourcePull,
    amount: sourcePull.signedAmount,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
    createdHeight: 0,
    createdTimestamp: NOW,
  });

  const closeTx: Extract<AccountTx, { type: 'cross_pull_close' }> = {
    type: 'cross_pull_close',
    data: {
      pullId: sourcePull.pullId,
      binary: '0x',
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
    },
  };
  const closed = await applyAccountTxToMutableReplica(
    account,
    closeTx,
    sourceHub.toLowerCase() < sourceUser.toLowerCase(),
    NOW + 1,
    1,
  );
  expect(closed.ok).toBe(true);
  expect(account.state.pulls?.has(sourcePull.pullId)).toBe(false);
  const closeOutputs = [];
  applyCommittedCrossJurisdictionAccountTxFollowup(sourceState, sourceUser, closeTx, NOW + 1, { outputs: closeOutputs, swapOffersCreated: [], accountTxs: [], candidateEffects: [] } as never);
  expect(isCrossJurisdictionTerminalStatus(
    sourceState.crossJurisdictionSwaps?.get(route.orderId)?.status,
  )).toBe(true);

  const beforeAckRoot = computeCanonicalEntityConsensusStateHashCold(sourceState);
  const first = await handleCrossJurisdictionFillNoticeEntityTx(createEntityFrameCandidateState(sourceState), ack, env);
  expect(first.outputs).toEqual([]);
  expect(computeCanonicalEntityConsensusStateHashCold(first.newState)).toBe(beforeAckRoot);
  const duplicate = await handleCrossJurisdictionFillNoticeEntityTx(createEntityFrameCandidateState(first.newState), ack, env);
  expect(duplicate.outputs).toEqual([]);
  expect(computeCanonicalEntityConsensusStateHashCold(duplicate.newState)).toBe(beforeAckRoot);
});

test('removal ack ahead of a stale source mirror cancels at the book progress', async () => {
  const env = createEmptyEnv('ahead-removal-ack');
  env.state.timestamp = NOW;
  const route = preparedRoute(env.runtimeSeed ?? 'ahead-removal-ack');
  const ratio = 0x8000;
  const progressed: CrossJurisdictionSwapRoute = {
    ...route,
    status: 'partially_filled',
    fillSeq: 1,
    cumulativeFillRatio: ratio,
    executionSourceAmount: 500n,
    executionTargetAmount: 450n,
  };

  // The remote book already filled seq 1; its notice has not reached the source Hub yet.
  const remoteBook = makeState(targetHub, targetHubSigner, targetJ, targetUser);
  remoteBook.timestamp = NOW;
  remoteBook.crossJurisdictionSwaps?.set(route.orderId, progressed);
  const removal = removeOrder(remoteBook, route.orderId);
  const ack = finalNotice(removal.outputs);
  expect(ack.data.fillSeq).toBe(1);

  const sourceState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
  sourceState.timestamp = NOW;
  sourceState.crossJurisdictionSwaps?.set(route.orderId, { ...route });
  const account = getTestAccountForWrite(sourceState, sourceUser);
  putTestCrossPull(account, route);

  const acked = await handleCrossJurisdictionFillNoticeEntityTx(createEntityFrameCandidateState(sourceState), ack, env);
  const mirror = acked.newState.crossJurisdictionSwaps?.get(route.orderId);
  expect(mirror?.status).toBe('clear_requested');
  expect(mirror?.fillSeq).toBe(1);
  expect(mirror?.cumulativeFillRatio).toBe(ratio);
  expect([mirror?.executionSourceAmount, mirror?.executionTargetAmount]).toEqual([500n, 450n]);
  expect(acked.outputs.flatMap(output => output.entityTxs ?? []).map(tx => tx.type)).toEqual(['requestCrossJurisdictionClear']);
});

test('an order removed before its admission arrives is never booked', async () => {
  const env = createEmptyEnv('removal-before-admission');
  env.state.timestamp = NOW;
  const route = preparedRoute(env.runtimeSeed ?? 'removal-before-admission');
  const book = makeState(targetHub, targetHubSigner, targetJ, targetUser);
  book.timestamp = NOW;
  book.crossJurisdictionSwaps?.set(route.orderId, route);
  const removal = removeOrder(book, route.orderId);
  expect(removal.outputs).toHaveLength(1);

  const admitted = await applyEntityTx(env, removal.newState, { type: 'admitCrossJurisdictionBookOrder', data: { orderId: route.orderId } });
  expect(admitted.skippedError).toBeUndefined();
  expect(admitted.swapOffersCreated ?? []).toEqual([]);
  expect(admitted.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('clear_requested');
});

test('admitting and removing a cross-j order in one frame skips matching', async () => {
  const seed = 'admit-and-remove-in-one-frame';
  const env = createEmptyEnv(seed);
  env.state.timestamp = NOW + 1;
  env.state.jReplicas.set(targetJ.name, createTestJReplica({
    name: targetJ.name,
    chainId: targetJ.chainId!,
    contracts: { depository: targetJ.depositoryAddress!, entityRegistry: targetJ.entityRegistryAddress! },
    tokenRegistry: catalogTokenRegistry,
  }));
  const initial = preparedRoute(seed);
  const amount = 100_000_000n;
  const order = preparedRoute(seed, {
    orderId: 'removed-in-frame',
    source: { ...initial.source, amount },
    target: { ...initial.target, amount },
  });
  const opposite = preparedRoute(seed, {
    orderId: 'resting-opposite',
    sourceHubSignerId: targetHubSigner,
    targetHubSignerId: sourceHubSigner,
    source: { ...order.target, entityId: targetUser, counterpartyEntityId: targetHub },
    target: { ...order.source, entityId: sourceHub, counterpartyEntityId: sourceUser },
  });
  const book = makeState(targetHub, targetHubSigner, targetJ, targetUser);
  book.timestamp = NOW;
  book.crossJurisdictionSwaps!.set(order.orderId, order);
  book.crossJurisdictionSwaps!.set(opposite.orderId, opposite);
  const ext = createOrderbookExtState({
    entityId: targetHub, name: 'cross', minTradeSize: 0n, referenceTokenId: 1,
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  });
  book.orderbookExt = ext;
  const oppositeKey = `${targetUser}:${opposite.orderId}`;
  const market = buildCrossMarketOfferFromBookOrder(book, oppositeKey);
  if (!market) throw new Error('TEST_CROSS_MARKET_MISSING');
  const { pairId, makerId, side, priceTicks } = market;
  const qtyLots = crossJurisdictionExecutableQtyLotsForDimensions(6, 6, amount, amount, priceTicks);
  replaceOrderbookPair(ext, pairId, createBook({ bucketWidthTicks: 10_000n, maxOrders: 100, stpPolicy: 1 }));
  expect(materializeCrossJurisdictionBookRemainder(book, opposite, {
    pairId, ownerId: makerId, side, priceTicks, qtyLots,
  }, [])).toBe(true);

  const fromSourceHub = (
    type: 'admitCrossJurisdictionBookOrder' | 'removeCrossJurisdictionBookOrder',
  ): EntityTx => ({
    type: 'runtimeOutput',
    data: {
      protocol: 'cross-j', sourceEntityId: sourceHub, sourceSignerId: sourceHubSigner, targetEntityId: targetHub,
      entityTxs: [{ type, data: { orderId: order.orderId } }],
    },
  });
  const admit = fromSourceHub('admitCrossJurisdictionBookOrder');
  const remove = fromSourceHub('removeCrossJurisdictionBookOrder');
  const result = await applyEntityFrameWithMaterializedTestInfraContext(env, book, [admit, remove]);
  expect(hasCrossJurisdictionBookOrder(result.newState, order)).toBe(false);
  const remainingBook = result.newState.orderbookExt!.books.get(pairId)!;
  expect(remainingBook.tradeCount).toBe(0);
  expect(getBookOrders(remainingBook)).toMatchObject([{ orderId: oppositeKey, qtyLots }]);
  expect(result.newState.crossJurisdictionSwaps?.get(opposite.orderId)).toEqual(opposite);
  expect(result.newState.crossJurisdictionSwaps?.get(order.orderId)).toEqual({
    ...order, status: 'clear_requested', updatedAt: env.state.timestamp,
  });
  expect(result.outputs.flatMap(output => output.entityTxs ?? [])).toEqual([{
    type: 'crossJurisdictionFillNotice',
    data: { orderId: order.orderId, fillSeq: 0, cumulativeExecutionSourceAmount: 0n,
      cumulativeExecutionTargetAmount: 0n, cancelRemainder: true },
  }]);

  // The same liquidity crosses if admission is allowed through without removal.
  const admitted = await applyEntityFrameWithMaterializedTestInfraContext(env, book, [admit]);
  expect(admitted.newState.crossJurisdictionSwaps?.get(order.orderId)?.executionSourceAmount).toBeGreaterThan(0n);
});
