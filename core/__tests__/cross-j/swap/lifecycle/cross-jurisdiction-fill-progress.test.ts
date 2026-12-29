/**
 * Layer 1 cross-j fill progress: one uint16 ratio per order, Hub-internal.
 * The matcher fill reaches the book owner and the source Hub inside the
 * Entity frame; nothing enters a bilateral Account frame. Users learn the
 * outcome from the pull close, which retires the source offer.
 */
import { describe, expect, test } from 'bun:test';

import { applyEntityTx } from '../../../../entity/tx/apply';
import { applyAccountTxToMutableReplica as applyAccountTx } from '../../../../account/tx/apply';
import { createDefaultDelta } from '../../../../account/state/delta';
import { PersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { createEmptyEnv } from '../../../../runtime';
import {
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  crossJurisdictionFillRatioAfter,
  deriveCrossJurisdictionPrivateSeed,
  getCrossJurisdictionCommittedFillAmounts,
} from '../../../../extensions/cross-j/index';
import {
  buildCrossJurisdictionCancelInstruction,
  buildCrossJurisdictionFillInstruction,
  buildCrossJurisdictionMarketOffer,
  type CrossJurisdictionFillInstruction,
  crossJurisdictionRouteOffer,
} from '../../../../extensions/cross-j/orderbook';
import { applyCommittedCrossJurisdictionAccountTxFollowup } from '../../../../entity/tx/handlers/account-cross-j-followups';
import {
  applyCrossJurisdictionOrderbookFill,
  applyCrossJurisdictionOrderbookFills,
} from '../../../../entity/tx/handlers/cross-j/fill';
import { updateBookOrderForProgress } from '../../../../entity/tx/handlers/cross-j/book-order';
import { buildCrossMarketOfferFromBookOrder, crossMarketOfferLots } from '../../../../entity/tx/handlers/account/orderbook/helpers';
import {
  createBook,
  createOrderbookExtState,
  crossJurisdictionExecutableQtyLotsForDimensions,
  getBookOrder,
  getSwapLotScaleForDecimals,
  getSwapPairDimensions,
} from '../../../../books/swap';
import { commitEntityFrameCandidateState, createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { rebuildOrderbookPairIndex, replaceOrderbookPair } from '../../../../books/swap/order-index';
import {
  hasCrossJurisdictionBookOrder,
  materializeCrossJurisdictionBookRemainder,
  resizeCrossJurisdictionBookOrder,
} from '../../../../books/swap/cross-j';
import { processOrderbookSwaps } from '../../../../entity/tx/handlers/account/orderbook';
import { markWorkingOrderbookOffer, normalizeSwapOfferForOrderbook, swapKey } from '../../../../books/swap/swap-execution';
import type { EntityCandidateEffect, EntityInput, EntityState } from '../../../../entity/types';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import {
  addr,
  entity,
  getTestAccountForWrite,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  putTestAccountDelta,
  putTestCrossPull,
} from '../../../helpers/cross-j';

const eth = makeJurisdiction('Ethereum', 1, '11', '12');
const base = makeJurisdiction('Base', 8453, '21', '22');
// The Hub on the lower chain id keeps the book, so an order from here has its book at the target Hub.
const far = makeJurisdiction('Far', 9999, '31', '32');
const sourceUser = entity('a1');
const sourceHub = entity('a2');
const targetHub = entity('a3');
const targetUser = entity('a4');
const sourceHubSigner = addr('b2');
const targetHubSigner = addr('b3');
const SOURCE_TOTAL = 40_000_000_000_000_000n;
const TARGET_TOTAL = 100_000_000_000_000_000_000n;
const NOW = 10_000;

const prepareRoute = (orderId: string, bookOwner: string, runtimeSeed = `fill-progress:${orderId}`): CrossJurisdictionSwapRoute => ({
  ...buildPreparedCrossJurisdictionRoute(
    {
      orderId,
      sourceHubSignerId: sourceHubSigner,
      targetHubSignerId: targetHubSigner,
      source: { jurisdiction: jref(bookOwner === targetHub ? far : eth), entityId: sourceUser, counterpartyEntityId: sourceHub, tokenId: 1, amount: SOURCE_TOTAL },
      target: { jurisdiction: jref(base), entityId: targetHub, counterpartyEntityId: targetUser, tokenId: 1, amount: TARGET_TOTAL },
      status: 'resting',
      createdAt: NOW,
      updatedAt: NOW,
    },
    { runtimeSeed, now: NOW },
  ),
  status: 'resting',
});

/** Book-owner Entity state with the open route, its live book and (on the source Hub) the Account's source Pull. */
const bookOwnerState = (route: CrossJurisdictionSwapRoute, ownerId: string, signerId: string, maxOrders = 10_000): {
  state: EntityState;
  namespacedOrderId: string;
} => {
  const counterparty = ownerId === sourceHub ? sourceUser : targetUser;
  const state = makeState(ownerId, signerId, ownerId === sourceHub ? eth : base, counterparty);
  state.timestamp = NOW;
  state.crossJurisdictionSwaps?.set(route.orderId, { ...route });
  if (ownerId === sourceHub) {
    const account = getTestAccountForWrite(state, sourceUser);
    putTestCrossPull(account, route);
  }
  const namespacedOrderId = swapKey(sourceUser, route.orderId);
  const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId);
  if (!meta) throw new Error('TEST_CROSS_META_MISSING');
  state.orderbookExt = createOrderbookExtState({
    entityId: ownerId,
    name: 'Hub',
    spreadDistribution: { makerBps: 0, takerBps: 0, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: ownerId,
    minTradeSize: 0n,
  });
  replaceOrderbookPair(state.orderbookExt, meta.pairId, createBook({ bucketWidthTicks: 10_000n, maxOrders, stpPolicy: 1 }));
  return { state, namespacedOrderId };
};

const fillInstruction = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  namespacedOrderId: string,
  share: (lots: bigint) => bigint,
): CrossJurisdictionFillInstruction => {
  const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId);
  if (!meta) throw new Error('TEST_CROSS_META_MISSING');
  const { baseTokenDecimals } = getSwapPairDimensions(meta.side, meta.offer);
  const filledLots = share(meta.baseAmount / getSwapLotScaleForDecimals(baseTokenDecimals));
  const instruction = buildCrossJurisdictionFillInstruction(sourceUser, route.orderId, namespacedOrderId, meta, {
    filledLots,
    weightedCost: meta.priceTicks * filledLots,
  });
  if (!instruction) throw new Error('TEST_CROSS_FILL_INSTRUCTION_MISSING');
  return instruction;
};

const bookRow = (state: EntityState, pairId: string, namespacedOrderId: string) => {
  const book = state.orderbookExt?.books.get(pairId);
  return book ? getBookOrder(book, namespacedOrderId) : undefined;
};

describe('cross-j ratio-only fill progress', () => {
  test('partial WETH/USDC remainder retains the original ask price across ratio rounding', () => {
    const route = prepareRoute('price-rounding', sourceHub);
    const normalized = normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), sourceUser);
    const intent = {
      ...route,
      source: { ...route.source, tokenId: 2, amount: 40_000_000_000_000_000n },
      target: { ...route.target, tokenId: 1, amount: 100_000_000n },
    };
    const initial = buildCrossJurisdictionMarketOffer({ ...normalized, crossJurisdiction: intent }, sourceHub);
    const partial = buildCrossJurisdictionMarketOffer({
      ...normalized,
      crossJurisdiction: {
        ...intent,
        status: 'partially_filled',
        cumulativeFillRatio: 16_383,
      },
    }, sourceHub);
    expect(initial?.priceTicks).toBe(25_000_000n);
    expect(partial?.priceTicks).toBe(initial?.priceTicks);
  });

  test('partial fill on the source Hub book owner advances route and row without an Account tx or output', () => {
    const route = prepareRoute('fill-partial', sourceHub);
    const { state, namespacedOrderId } = bookOwnerState(route, sourceHub, sourceHubSigner);
    const initialPrice = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId)?.priceTicks;
    const instruction = fillInstruction(state, route, namespacedOrderId, lots => lots / 4n);
    expect(instruction.cancelRemainder).toBe(false);
    const ratio = crossJurisdictionFillRatioAfter(route, instruction.executionTargetAmount);
    expect(ratio).toBeGreaterThan(0);
    expect(ratio).toBeLessThan(65_535);

    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFill(state, instruction, outputs, []);

    expect(outputs).toHaveLength(0);
    const mirror = state.crossJurisdictionSwaps?.get(route.orderId);
    expect(mirror?.status).toBe('partially_filled');
    expect(mirror?.fillSeq).toBe(1);
    expect(mirror?.cumulativeFillRatio).toBe(ratio);
    expect(getCrossJurisdictionCommittedFillAmounts(mirror!)).toMatchObject({
      filledSourceAmount: SOURCE_TOTAL * BigInt(ratio) / 65_535n,
      filledTargetAmount: TARGET_TOTAL * BigInt(ratio) / 65_535n,
    });
    const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId);
    expect(meta?.priceTicks, 'partial fill must preserve the signed limit price').toBe(initialPrice);
    const row = bookRow(state, meta!.pairId, `${sourceUser}:${route.orderId}`);
    const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(meta!.side, meta!.offer);
    expect(row?.qtyLots).toBe(crossJurisdictionExecutableQtyLotsForDimensions(
      baseTokenDecimals, quoteTokenDecimals, meta!.baseAmount, meta!.quoteAmount, meta!.priceTicks,
    ));
    expect(state.accounts.get(sourceUser)?.mempool).toHaveLength(0);
    expect(state.accounts.get(sourceUser)?.state.pulls?.has(route.sourcePull!.pullId)).toBe(true);
  });

  test('full fill on the source Hub book owner requests the clear as a full fill and closes the row', () => {
    const route = prepareRoute('fill-full', sourceHub);
    const { state, namespacedOrderId } = bookOwnerState(route, sourceHub, sourceHubSigner);
    const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId)!;
    const instruction = fillInstruction(state, route, namespacedOrderId, lots => lots);
    expect(instruction.executionTargetAmount).toBe(TARGET_TOTAL);
    expect(instruction.cancelRemainder).toBe(false);

    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFill(state, instruction, outputs, []);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.entityId).toBe(sourceHub);
    expect(outputs[0]?.entityTxs).toEqual([
      { type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: false } },
    ]);
    const mirror = state.crossJurisdictionSwaps?.get(route.orderId);
    expect(mirror?.status).toBe('clear_requested');
    expect(getCrossJurisdictionCommittedFillAmounts(mirror!).filledTargetAmount).toBe(TARGET_TOTAL);
    expect(bookRow(state, meta.pairId, `${sourceUser}:${route.orderId}`)).toBeFalsy();
    expect(state.accounts.get(sourceUser)?.mempool).toHaveLength(0);
  });

  test('remote book owner sends one fill notice to the source Hub and keeps its own mirror', () => {
    const route = prepareRoute('fill-remote', targetHub);
    const { state, namespacedOrderId } = bookOwnerState(route, targetHub, targetHubSigner);
    const instruction = fillInstruction(state, route, namespacedOrderId, lots => lots / 4n);

    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFill(state, instruction, outputs, []);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.entityId).toBe(sourceHub);
    expect(outputs[0]?.signerId).toBe(sourceHubSigner);
    expect(outputs[0]?.entityTxs).toEqual([{
      type: 'crossJurisdictionFillNotice',
      data: {
        orderId: route.orderId,
        fillSeq: 1,
        cumulativeExecutionSourceAmount: instruction.executionSourceAmount,
        cumulativeExecutionTargetAmount: instruction.executionTargetAmount,
        cancelRemainder: false,
      },
    }]);
    expect(state.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('partially_filled');
    expect(state.crossJurisdictionSwaps?.get(route.orderId)?.fillSeq).toBe(1);
  });

  test('a full book frees completed maker slots before inserting an earlier taker remainder', () => {
    const maker = prepareRoute('maker', sourceHub);
    const taker = prepareRoute('taker', sourceHub);
    const closing = prepareRoute('closing', sourceHub);
    const { state, namespacedOrderId: makerId } = bookOwnerState(maker, sourceHub, sourceHubSigner, 2);
    for (const route of [taker, closing]) state.crossJurisdictionSwaps!.set(route.orderId, { ...route });
    const takerId = swapKey(sourceUser, taker.orderId);
    const closingId = swapKey(sourceUser, closing.orderId);
    const meta = buildCrossMarketOfferFromBookOrder(state, makerId)!;
    const qtyLots = crossMarketOfferLots(meta);
    // Publish each row through the normal write path so both are present in the order-to-pair index.
    for (const route of [maker, closing]) {
      expect(materializeCrossJurisdictionBookRemainder(state, route, {
        pairId: meta.pairId, ownerId: meta.makerId, side: meta.side, priceTicks: meta.priceTicks, qtyLots,
      }, [])).toBe(true);
      expect(hasCrossJurisdictionBookOrder(state, route)).toBe(true);
    }
    expect(state.orderbookExt!.books.get(meta.pairId)!.orders.size).toBe(2);

    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFills(state, [
      fillInstruction(state, maker, makerId, lots => lots / 2n),
      fillInstruction(state, taker, takerId, lots => lots / 2n),
      fillInstruction(state, closing, closingId, lots => lots),
    ], outputs, []);
    const after = state.orderbookExt!.books.get(meta.pairId)!;
    expect(after.orders.size).toBe(2);
    expect(getBookOrder(after, closingId)).toBeNull();
    expect(hasCrossJurisdictionBookOrder(state, closing)).toBe(false);
    expect(hasCrossJurisdictionBookOrder(state, taker)).toBe(true);
    expect(getBookOrder(after, makerId)!.qtyLots).toBeLessThan(qtyLots);
    expect(getBookOrder(after, takerId)!.qtyLots).toBe(getBookOrder(after, makerId)!.qtyLots);
    expect(outputs.flatMap(output => output.entityTxs ?? [])).toEqual([
      { type: 'requestCrossJurisdictionClear', data: { orderId: closing.orderId, cancelRemainder: false } },
    ]);
  });

  test('two partial fills of one remote order emit both exact totals in order and rest one final row', () => {
    const route = prepareRoute('two-steps', targetHub);
    const { state, namespacedOrderId: id } = bookOwnerState(route, targetHub, targetHubSigner);
    const reference = bookOwnerState(route, targetHub, targetHubSigner).state;
    const first = fillInstruction(reference, route, id, lots => lots / 4n);
    applyCrossJurisdictionOrderbookFill(reference, first, [], []);
    const second = fillInstruction(reference, route, id, lots => lots / 2n);
    applyCrossJurisdictionOrderbookFill(reference, second, [], []);
    const source = first.executionSourceAmount + second.executionSourceAmount;
    const target = first.executionTargetAmount + second.executionTargetAmount;
    const notice = (fillSeq: number, cumulativeExecutionSourceAmount: bigint, cumulativeExecutionTargetAmount: bigint) => ({
      type: 'crossJurisdictionFillNotice',
      data: { orderId: route.orderId, fillSeq, cumulativeExecutionSourceAmount, cumulativeExecutionTargetAmount, cancelRemainder: false },
    });
    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFills(state, [first, second], outputs, []);
    expect(outputs.map(output => output.entityId)).toEqual([sourceHub, sourceHub]);
    expect(outputs.flatMap(output => output.entityTxs ?? [])).toEqual([
      notice(1, first.executionSourceAmount, first.executionTargetAmount),
      notice(2, source, target),
    ]);
    expect(state.crossJurisdictionSwaps!.get(route.orderId)).toEqual(reference.crossJurisdictionSwaps!.get(route.orderId));
    const meta = buildCrossMarketOfferFromBookOrder(reference, id)!;
    expect(state.orderbookExt!.books.get(meta.pairId)!.orders.size).toBe(1);
    expect(bookRow(state, meta.pairId, id)?.qtyLots).toBe(crossMarketOfferLots(meta));
  });

  test('cancel after a partial fill removes the row and requests a cancel-and-clear', () => {
    const route = prepareRoute('fill-cancel', sourceHub);
    const { state, namespacedOrderId } = bookOwnerState(route, sourceHub, sourceHubSigner);
    const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId)!;
    const partial = fillInstruction(state, route, namespacedOrderId, lots => lots / 2n);
    applyCrossJurisdictionOrderbookFill(state, partial, [], []);

    const cancel = buildCrossJurisdictionCancelInstruction(
      sourceUser,
      route.orderId,
      namespacedOrderId,
      state.crossJurisdictionSwaps!.get(route.orderId)!,
    );
    expect(cancel).toMatchObject({ fillSeq: 1, cancelRemainder: true });
    const outputs: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFill(state, cancel, outputs, []);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.entityTxs).toEqual([
      { type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: true } },
    ]);
    const mirror = state.crossJurisdictionSwaps?.get(route.orderId);
    expect(mirror?.status).toBe('clear_requested');
    expect(mirror?.cumulativeFillRatio).toBe(crossJurisdictionFillRatioAfter(route, partial.executionTargetAmount));
    expect(bookRow(state, meta.pairId, namespacedOrderId)).toBeFalsy();

    // A second cancel for the same progress is a no-op on an already requested clear.
    const again: EntityInput[] = [];
    applyCrossJurisdictionOrderbookFill(state, cancel, again, []);
    expect(again).toHaveLength(0);
  });

  test('fill notice: a same-seq notice with other amounts is refused, late fill after clear_requested is ignored', async () => {
    const env = createEmptyEnv('fill-progress-notice-fence');
    env.state.timestamp = NOW;
    env.quietRuntimeLogs = true;
    const route = prepareRoute('fill-notice-fence', targetHub);
    const state = makeState(sourceHub, sourceHubSigner, eth, sourceUser);
    state.crossJurisdictionSwaps?.set(route.orderId, {
      ...route,
      status: 'partially_filled',
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
    });

    const conflicting = await applyEntityTx(env, state, {
      type: 'crossJurisdictionFillNotice',
      data: { orderId: route.orderId, fillSeq: 1,
        cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n },
    });
    expect(conflicting.outputs).toHaveLength(0);
    expect(conflicting.newState.crossJurisdictionSwaps?.get(route.orderId))
      .toEqual(state.crossJurisdictionSwaps?.get(route.orderId));

    const requested = makeState(sourceHub, sourceHubSigner, eth, sourceUser);
    requested.crossJurisdictionSwaps?.set(route.orderId, {
      ...route,
      status: 'clear_requested',
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
    });
    const late = await applyEntityTx(env, requested, {
      type: 'crossJurisdictionFillNotice',
      data: { orderId: route.orderId, fillSeq: 2,
        cumulativeExecutionSourceAmount: SOURCE_TOTAL, cumulativeExecutionTargetAmount: TARGET_TOTAL },
    });
    expect(late.outputs).toHaveLength(0);
    const after = late.newState.crossJurisdictionSwaps?.get(route.orderId);
    expect(after?.status).toBe('clear_requested');
    expect(after?.cumulativeFillRatio).toBe(32_768);
    expect(after?.fillSeq).toBe(1);
  });

  test('fill notice: a later one stands for a lost one, and a disputed Account changes only the clear', async () => {
    const env = createEmptyEnv('fill-progress-notice-gap');
    env.state.timestamp = NOW;
    env.quietRuntimeLogs = true;
    const route = prepareRoute('fill-notice-gap', targetHub);
    for (const status of ['active', 'disputed'] as const) {
      const state = makeState(sourceHub, sourceHubSigner, eth, sourceUser);
      state.crossJurisdictionSwaps?.set(route.orderId, { ...route });
      getTestAccountForWrite(state, sourceUser).status = status;
      const filled = await applyEntityTx(env, state, {
        type: 'crossJurisdictionFillNotice',
        data: { orderId: route.orderId, fillSeq: 3,
          cumulativeExecutionSourceAmount: SOURCE_TOTAL, cumulativeExecutionTargetAmount: TARGET_TOTAL },
      });
      expect(filled.newState.crossJurisdictionSwaps?.get(route.orderId)).toMatchObject({
        status: 'clear_requested', fillSeq: 3, cumulativeFillRatio: 65_535,
      });
      expect(filled.outputs.flatMap(output => output.entityTxs ?? [])).toEqual([
        { type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: false } },
      ]);
    }
  });

  test('source cross_pull_close at the committed ratio retires the bound source offer', async () => {
    const env = createEmptyEnv('fill-progress-close');
    env.state.timestamp = NOW;
    const prepared = prepareRoute('fill-close', sourceHub, env.runtimeSeed!);
    const fillRatio = 0x8000;
    const privateSeed = deriveCrossJurisdictionPrivateSeed(env.runtimeSeed!, prepared);
    const binary = buildCrossJurisdictionPullReveal(prepared, fillRatio, privateSeed).binary;
    const account = makeAccount(sourceUser, sourceHub);
    const sourcePull = prepared.sourcePull!;
    const delta = { ...(account.state.deltas.get(sourcePull.tokenId) ?? createDefaultDelta(sourcePull.tokenId)) };
    const held = sourcePull.signedAmount >= 0n ? sourcePull.signedAmount : -sourcePull.signedAmount;
    if (sourcePull.signedAmount > 0n) delta.rightHold = held;
    else delta.leftHold = held;
    putTestAccountDelta(account, delta);
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [sourcePull.pullId, {
        pullId: sourcePull.pullId,
        tokenId: sourcePull.tokenId,
        amount: sourcePull.signedAmount,
        fullHash: sourcePull.fullHash,
        partialRoot: sourcePull.partialRoot,
        crossJurisdiction: buildCrossJurisdictionPullBinding(prepared, 'source'),
        createdHeight: 0,
        createdTimestamp: NOW,
      }],
    ]);

    const result = await applyAccountTx(
      account,
      { type: 'cross_pull_close', data: { pullId: sourcePull.pullId, crossJurisdiction: buildCrossJurisdictionPullBinding(prepared, 'source'), binary } },
      sourceHub.toLowerCase() < sourceUser.toLowerCase(),
      NOW,
      1,
    );
    expect(result.ok ? 'ok' : result.rejection.message).toBe('ok');
    expect(result.ok ? result.outcome : undefined).toBe('applied');
    expect(account.state.pulls?.has(sourcePull.pullId)).toBe(false);
  });

  test('source user mirror at resting settles from the committed close alone', () => {
    const env = createEmptyEnv('fill-progress-user-close');
    env.state.timestamp = NOW;
    const prepared = prepareRoute('fill-user-close', sourceHub, env.runtimeSeed!);
    const fillRatio = 0x8000;
    const privateSeed = deriveCrossJurisdictionPrivateSeed(env.runtimeSeed!, prepared);
    const binary = buildCrossJurisdictionPullReveal(prepared, fillRatio, privateSeed).binary;
    const filledSource = (SOURCE_TOTAL * BigInt(fillRatio)) / 65_535n;
    // The user never sees fill progress: its mirror still says resting.
    const state = makeState(sourceUser, addr('b1'), eth, sourceHub);
    state.timestamp = NOW;
    state.crossJurisdictionSwaps?.set(prepared.orderId, { ...prepared, status: 'resting' });
    const outputs: EntityInput[] = [];
    const told: EntityCandidateEffect[] = [];
    applyCommittedCrossJurisdictionAccountTxFollowup(state, sourceHub, { type: 'cross_pull_close', data: { pullId: prepared.sourcePull!.pullId, crossJurisdiction: buildCrossJurisdictionPullBinding(prepared, 'source'), binary } }, NOW, { outputs: outputs, swapOffersCreated: [], accountTxs: [], candidateEffects: told } as never);
    const route = state.crossJurisdictionSwaps!.get(prepared.orderId)!;
    expect(route.status).toBe('settled');
    const committed = getCrossJurisdictionCommittedFillAmounts(route);
    expect(committed.filledSourceAmount).toBe(filledSource);
    // The mirror is forgotten later, so the person learns the traded part from this event.
    expect(told).toMatchObject([{
      kind: 'runtimeEvent',
      eventName: 'CrossSwapClosed',
      data: {
        entityId: sourceUser, counterpartyId: sourceHub, orderId: prepared.orderId, leg: 'source',
        sourceJurisdiction: prepared.source.jurisdiction, sourceAmount: filledSource,
        targetJurisdiction: prepared.target.jurisdiction, targetAmount: committed.filledTargetAmount,
      },
    }]);
    expect(outputs).toEqual([]);
  });

  test('sub-step partial fill that leaves resting qtyLots unchanged does not halt with BOOK_ORDER_REDUCTION_INVALID', () => {
    const route = prepareRoute('fill-substep-same-lots', sourceHub);
    const { state, namespacedOrderId } = bookOwnerState(route, sourceHub, sourceHubSigner);
    const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId)!;
    // Materialize the resting row with a first ratio-advancing partial fill.
    const instruction = fillInstruction(state, route, namespacedOrderId, lots => lots / 4n);
    applyCrossJurisdictionOrderbookFill(state, instruction, [], []);
    const afterFirstFill = state.crossJurisdictionSwaps!.get(route.orderId)!;
    expect(afterFirstFill.status).toBe('partially_filled');
    const rowAfterFirstFill = bookRow(state, meta.pairId, namespacedOrderId)!;
    expect(rowAfterFirstFill.qtyLots).toBeGreaterThan(0n);
    // Advance fillSeq and executed amounts inside the same ratio bucket so qtyLots stays identical.
    const subStepRoute: CrossJurisdictionSwapRoute = {
      ...afterFirstFill,
      fillSeq: (afterFirstFill.fillSeq ?? 0) + 1,
      executionSourceAmount: (afterFirstFill.executionSourceAmount ?? 0n) + 1n,
      executionTargetAmount: (afterFirstFill.executionTargetAmount ?? 0n) + 1n,
    };
    expect(() => updateBookOrderForProgress(state, [subStepRoute], [])).not.toThrow();
    expect(bookRow(state, meta.pairId, namespacedOrderId)?.qtyLots).toBe(rowAfterFirstFill.qtyLots);
    expect(resizeCrossJurisdictionBookOrder(state, subStepRoute, rowAfterFirstFill.qtyLots, [])).toBe(true);
  });

  test('updateBookOrderForProgress removes the resting row when remaining executable qtyLots hits zero', () => {
    const route = prepareRoute('fill-zero-lots', sourceHub);
    const { state, namespacedOrderId } = bookOwnerState(route, sourceHub, sourceHubSigner);
    const instruction = fillInstruction(state, route, namespacedOrderId, lots => lots / 4n);
    applyCrossJurisdictionOrderbookFill(state, instruction, [], []);
    const meta = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId)!;
    expect(bookRow(state, meta.pairId, namespacedOrderId)).toBeDefined();
    // Sub-lot dust remaining (ratio 65_534 leaves non-zero baseAmount < 1 lot, so qtyLots === 0n).
    const dustRoute: CrossJurisdictionSwapRoute = {
      ...state.crossJurisdictionSwaps!.get(route.orderId)!,
      status: 'partially_filled',
      fillSeq: 2,
      cumulativeFillRatio: 65_534,
      executionSourceAmount: SOURCE_TOTAL - 1n,
      executionTargetAmount: TARGET_TOTAL - 1n,
    };
    const dustMeta = buildCrossJurisdictionMarketOffer(
      normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(dustRoute), sourceUser),
      sourceHub,
    )!;
    const dustDims = getSwapPairDimensions(dustMeta.side, dustMeta.offer);
    expect(crossJurisdictionExecutableQtyLotsForDimensions(
      dustDims.baseTokenDecimals, dustDims.quoteTokenDecimals,
      dustMeta.baseAmount, dustMeta.quoteAmount, dustMeta.priceTicks,
    )).toBe(0n);
    expect(() => updateBookOrderForProgress(state, [dustRoute], [])).not.toThrow();
    expect(bookRow(state, meta.pairId, namespacedOrderId)).toBeNull();
  });

  test('a match takes an order that may not trade any more out of the published book too', () => {
    const over = prepareRoute('match-over', sourceHub);
    const maker = prepareRoute('match-maker', sourceHub);
    const start = bookOwnerState(over, sourceHub, sourceHubSigner, 2);
    const { namespacedOrderId } = start;
    let { state } = start;
    const { pairId } = buildCrossMarketOfferFromBookOrder(state, namespacedOrderId)!;
    const takerUser = entity('b1');
    const opposite = (orderId: string, pays: bigint, buys: bigint): CrossJurisdictionSwapRoute => ({
      ...buildPreparedCrossJurisdictionRoute({
        orderId,
        sourceHubSignerId: targetHubSigner,
        targetHubSignerId: sourceHubSigner,
        source: { jurisdiction: jref(base), entityId: takerUser, counterpartyEntityId: targetHub, tokenId: 1, amount: pays },
        target: { jurisdiction: jref(eth), entityId: sourceHub, counterpartyEntityId: entity('b2'), tokenId: 1, amount: buys },
        status: 'resting',
        createdAt: NOW,
        updatedAt: NOW,
      }, { runtimeSeed: orderId, now: NOW }),
      status: 'resting',
    });
    /** One Entity frame of this Hub: its offers are matched, its books installed, its fills applied. */
    const frame = (routes: CrossJurisdictionSwapRoute[], changed: CrossJurisdictionSwapRoute[] = []): void => {
      const next = createEntityFrameCandidateState(state);
      for (const route of [...changed, ...routes]) next.crossJurisdictionSwaps!.set(route.orderId, route);
      const offers = routes.map(route =>
        markWorkingOrderbookOffer(normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId)));
      const matched = processOrderbookSwaps(next, offers, { tokenRegistry: [] });
      for (const { pairId: id, book } of matched.bookUpdates) replaceOrderbookPair(next.orderbookExt!, id, book);
      applyCrossJurisdictionOrderbookFills(next, matched.crossJurisdictionFills, [], []);
      state = commitEntityFrameCandidateState(next);
    };
    frame([over, maker]);
    expect(state.orderbookExt!.books.get(pairId)!.orders.size).toBe(2);
    // The index of a restarted Hub is built from the book, so the live one must name every order of the book too.
    const live = new Map(state.orderbookExt!.orderPairs);
    expect(live).toEqual(rebuildOrderbookPairIndex(state.orderbookExt!));

    // The first taker passes `over`, consumes the live maker and rests with the remainder. The second one asks for a
    // lower price and meets nobody: it rests in the place of `over`, or it would be closed for a full book.
    const first = opposite('match-first', TARGET_TOTAL * 2n, SOURCE_TOTAL * 2n);
    const second = opposite('match-second', TARGET_TOTAL / 2n, SOURCE_TOTAL);
    frame([first, second], [{ ...over, status: 'clearing' }]);
    const book = state.orderbookExt!.books.get(pairId)!;
    expect(getBookOrder(book, namespacedOrderId)).toBeNull();
    expect(getBookOrder(book, swapKey(takerUser, first.orderId))).not.toBeNull();
    expect(getBookOrder(book, swapKey(takerUser, second.orderId))).not.toBeNull();
    expect(book.orders.size).toBe(2);
  });
});
