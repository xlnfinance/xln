import { describe, expect, test } from 'bun:test';
import { cloneCrossJurisdictionRoute, buildCrossJurisdictionPullBinding, buildCrossJurisdictionPullReveal, buildPreparedCrossJurisdictionRoute, deriveCrossJurisdictionPrivateSeed, withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { RESPONSE_SECONDS } from '../../../account/config/dispute-config';
import {
  assertRuntimeOutputAuthorization,
  buildEntityTransactionProposalAction,
  isCollectiveEntityActionTx,
} from '../../../entity/auth/authorization';
import { assertCrossJurisdictionRouteTokensKnown } from '../../../entity/tx/handlers/cross-j/peer-route';
import { selectMatchedCrossJAccountInputPairs } from '../../../runtime/delivery/topology/entity-routing';
import type { RoutedEntityInput } from '../../../runtime/types';
import { crossJOpeningEnd } from '../../../extensions/cross-j/deadlines';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/market';
import { buildCrossMarketOfferFromBookOrder } from '../../../entity/tx/handlers/account/orderbook/helpers';
import { applyCommand, createBook, createOrderbookExtState, crossJurisdictionExecutableQtyLotsForDimensions, getSwapPairDimensions, recordAcceptedUsdAskPrice } from '../../../books/swap';
import { hasCrossJurisdictionBookOrder, materializeCrossJurisdictionBookRemainder } from '../../../books/swap/cross-j';
import { replaceOrderbookPair } from '../../../books/swap/order-index';
import { createDefaultDelta } from '../../../account/state/delta';
import { appendDefaultProposerCrossJMaterializations } from '../../../entity/transition/cross-j-proposer-materialization';
import { normalizeSwapOfferForOrderbook } from '../../../books/swap/swap-execution';
import { buildCrossJurisdictionMarketOffer, crossJurisdictionRouteOffer } from '../../../extensions/cross-j/orderbook';
import {
  applyCommittedCrossJurisdictionAccountTxFollowup,
} from '../../../entity/tx/handlers/account-cross-j-followups';
import {
  handleAdmitCrossJurisdictionBookOrderEntityTx,
  handleRemoveCrossJurisdictionBookOrderEntityTx,
} from '../../../entity/tx/handlers/cross-j/book-order';
import {
  handleMaterializeCrossJurisdictionClearEntityTx,
  handleRequestCrossJurisdictionClearEntityTx,
} from '../../../entity/tx/handlers/cross-j/clear';
import {
  applyCrossJurisdictionOrderbookFills,
} from '../../../entity/tx/handlers/cross-j/fill';
import {
  endCrossJurisdictionOpening,
  isUnansweredHubOpening,
  storeCrossJurisdictionRoute,
} from '../../../entity/tx/handlers/cross-j/route-lifetime';
import {
  handleMaterializeCrossJurisdictionSwapEntityTx,
  handleRegisterCrossJurisdictionSwapEntityTx,
} from '../../../entity/tx/handlers/cross-j/setup';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../entity/tx/handlers/cross-j/sweep';
import { validateCrossJurisdictionDisputeRoute } from '../../../entity/tx/handlers/dispute/start-admission';
import { cancelHook, initCrontab } from '../../../entity/scheduler';
import { createEmptyEnv } from '../../../runtime';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { EntityCollectionCandidateMap, PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityInput, EntityOutput, EntityState } from '../../../entity/types';
import type { AccountTxTarget, SwapOfferEvent } from '../../../entity/tx/handlers/account';
import {
  addReplica,
  entity,
  getTestAccountForWrite,
  installJurisdictions,
  jref,
  makeJurisdiction,
  makeState,
  putTestAccountDelta,
  putTestCrossPull,
  registerTestSigner,
} from '../../helpers/cross-j';

const CREATED_AT = 10_000;
const DAY = 24 * 60 * 60 * 1_000;
const SEC = 1_000;

const buildFixture = (seed: string, opts?: { sourceChainId?: number; targetChainId?: number }) => {
  const env = createEmptyEnv(seed);
  const sourceHubSigner = registerTestSigner(env, seed, '1');
  const targetHubSigner = registerTestSigner(env, seed, '2');
  const sourceSigner = registerTestSigner(env, seed, '3');
  const targetSigner = registerTestSigner(env, seed, '4');
  // By default chainId 1 < 8453 so sourceHub is the lower-chainId bookOwner.
  // Swap to sourceChainId=8453, targetChainId=1 when testing targetHub === bookOwner.
  const sourceJ = makeJurisdiction('Source', opts?.sourceChainId ?? 1, '11', '12');
  const targetJ = makeJurisdiction('Target', opts?.targetChainId ?? 8453, '21', '22');
  installJurisdictions(env, sourceJ, targetJ);
  const [sourceUserId, sourceHubId, targetHubId, targetUserId] = [entity('a1'), entity('a2'), entity('a3'), entity('a4')];

  const intent = (
    orderId: string,
    overrides: Partial<CrossJurisdictionSwapRoute> = {},
  ): CrossJurisdictionSwapRoute => ({
    orderId,
    sourceSignerId: sourceSigner,
    targetSignerId: targetSigner,
    sourceHubSignerId: sourceHubSigner,
    targetHubSignerId: targetHubSigner,
    source: {
      jurisdiction: jref(sourceJ),
      entityId: sourceUserId,
      counterpartyEntityId: sourceHubId,
      tokenId: 1,
      amount: 1_000_000_000n,
    },
    target: {
      jurisdiction: jref(targetJ),
      entityId: targetHubId,
      counterpartyEntityId: targetUserId,
      tokenId: 1,
      amount: 900_000_000n,
    },
    status: 'intent',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  });

  const resting = (orderId: string, overrides: Partial<CrossJurisdictionSwapRoute> = {}): CrossJurisdictionSwapRoute => ({
    ...buildPreparedCrossJurisdictionRoute(intent(orderId, overrides), { runtimeSeed: env.runtimeSeed!, now: CREATED_AT }),
    status: 'resting',
  });

  const sourceHub = makeState(sourceHubId, sourceHubSigner, sourceJ, sourceUserId);
  const targetHub = makeState(targetHubId, targetHubSigner, targetJ, targetUserId);
  const sourceUser = makeState(sourceUserId, sourceSigner, sourceJ, sourceHubId);
  const targetUser = makeState(targetUserId, targetSigner, targetJ, targetHubId);
  for (const s of [sourceHub, targetHub, sourceUser, targetUser]) {
    s.crontabState = initCrontab();
    s.timestamp = CREATED_AT;
  }
  addReplica(env, sourceHub, sourceHubSigner);
  addReplica(env, targetHub, targetHubSigner);
  addReplica(env, sourceUser, sourceSigner);
  addReplica(env, targetUser, targetSigner);

  return {
    env, sourceHub, targetHub, sourceUser, targetUser,
    sourceHubSigner, targetHubSigner, sourceSigner, targetSigner,
    sourceUserId, sourceHubId, targetHubId, targetUserId,
    sourceJ, targetJ, intent, resting,
  };
};

const installCrossJBook = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  state.orderbookExt = createOrderbookExtState({
    entityId: state.entityId,
    name: 'cross',
    minTradeSize: 0n,
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
    referenceTokenId: 1,
  });
  const offer = buildCrossMarketOfferFromBookOrder(state, `${route.source.entityId}:${route.orderId}`)!;
  const market = buildCrossJurisdictionMarketOffer(
    normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId),
    state.entityId,
  )!;
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(market.side, market.offer);
  const qtyLots = crossJurisdictionExecutableQtyLotsForDimensions(
    baseTokenDecimals,
    quoteTokenDecimals,
    market.baseAmount,
    market.quoteAmount,
    market.priceTicks,
  );
  replaceOrderbookPair(state.orderbookExt, offer.pairId, createBook({ bucketWidthTicks: 10_000n, maxOrders: 100, stpPolicy: 1 }));
  materializeCrossJurisdictionBookRemainder(state, route, {
    pairId: offer.pairId,
    ownerId: offer.makerId,
    side: offer.side,
    priceTicks: offer.priceTicks,
    qtyLots,
  }, []);
};

const expectReject = (fn: () => unknown, expectedCode: string): FailureDispositionError => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FailureDispositionError);
    const typed = err as FailureDispositionError;
    expect(typed.disposition).toBe('reject');
    expect(typed.code).toBe(expectedCode);
    return typed;
  }
  throw new Error('EXPECTED_REJECT_FAILURE');
};

describe('Cross-J audit P0/P1/P2 regressions', () => {
  test('P0-1A: Target Hub late lock commit after openingRefusal queues zero-close and stays disputable', () => {
    const f = buildFixture('p0-1a');
    const route = f.resting('t-late');
    storeCrossJurisdictionRoute(f.targetHub, { ...route, status: 'cancelled', openingRefusal: 'too-late' });

    const outputs: EntityInput[] = [];
    const offers: SwapOfferEvent[] = [];
    const accountTxs: AccountTxTarget[] = [];
    const applied = applyCommittedCrossJurisdictionAccountTxFollowup(
      f.targetHub,
      f.targetUserId,
      { type: 'cross_pull_lock', data: { leg: 'target', route } },
      outputs,
      CREATED_AT + 100,
      offers,
      accountTxs,
    );
    expect(applied).toBe(true);
    expect(offers).toEqual([]);
    expect(accountTxs).toHaveLength(1);
    expect(accountTxs[0]!.accountId).toBe(f.targetUserId);
    expect(accountTxs[0]!.tx).toMatchObject({
      type: 'cross_pull_close',
      data: { pullId: route.targetPull!.pullId, binary: '0x' },
    });

    // If the Pull is live in the Account on a refused-opening cancelled route, dispute must still be allowed.
    putTestCrossPull(getTestAccountForWrite(f.targetHub, f.targetUserId), route, 'target');
    expect(() => validateCrossJurisdictionDisputeRoute(f.targetHub, f.targetUserId, 't-late')).not.toThrow();

    // A normal cancelled route (no openingRefusal) or settled route must still be rejected as inactive.
    storeCrossJurisdictionRoute(f.targetHub, { ...route, status: 'cancelled' });
    expectReject(() => validateCrossJurisdictionDisputeRoute(f.targetHub, f.targetUserId, 't-late'), 'DISPUTE_START_CROSS_J_ROUTE_INACTIVE');
    storeCrossJurisdictionRoute(f.targetHub, { ...route, status: 'settled' });
    expectReject(() => validateCrossJurisdictionDisputeRoute(f.targetHub, f.targetUserId, 't-late'), 'DISPUTE_START_CROSS_J_ROUTE_INACTIVE');
  });

  test('P0-1B: User late lock commit after openingRefusal persists Pulls so zero-close, dispute, and sweep stay safe', () => {
    const f = buildFixture('p0-1b');
    // Real authorization intent has NO sourcePull / targetPull when endCrossJurisdictionOpening runs.
    const rawIntent = f.intent('u-late');
    f.targetUser.crossJurisdictionAuthorizations = new EntityCollectionCandidateMap(
      PersistentEntityCollectionMap.from([['u-late', rawIntent]]),
      cloneCrossJurisdictionRoute,
    );
    endCrossJurisdictionOpening(f.targetUser, 'u-late', 'too-late');
    const refused = f.targetUser.crossJurisdictionSwaps?.get('u-late');
    expect(refused?.status).toBe('cancelled');
    expect(refused?.openingRefusal).toBe('too-late');
    expect(refused?.sourcePull).toBeUndefined();
    expect(refused?.targetPull).toBeUndefined();

    // Now the late cross_pull_lock commits with full Pull descriptors.
    const route = f.resting('u-late');
    const outputs: EntityInput[] = [];
    const offers: SwapOfferEvent[] = [];
    const accountTxs: AccountTxTarget[] = [];
    expect(() => applyCommittedCrossJurisdictionAccountTxFollowup(
      f.targetUser,
      f.targetHubId,
      { type: 'cross_pull_lock', data: { leg: 'target', route } },
      outputs,
      CREATED_AT + 100,
      offers,
      accountTxs,
    )).not.toThrow();

    const updated = f.targetUser.crossJurisdictionSwaps?.get('u-late');
    expect(updated?.status).toBe('cancelled');
    expect(updated?.openingRefusal).toBe('too-late');
    expect(updated?.sourcePull?.pullId).toBe(route.sourcePull!.pullId);
    expect(updated?.targetPull?.pullId).toBe(route.targetPull!.pullId);
    expect(updated?.routeHash).toBe(route.routeHash);

    // Put the live Pull in the bilateral Account; cooperative zero-close, dispute, and 48h sweep must all work.
    putTestCrossPull(getTestAccountForWrite(f.targetUser, f.targetHubId), route, 'target');
    expect(() => validateCrossJurisdictionDisputeRoute(f.targetUser, f.targetHubId, 'u-late')).not.toThrow();

    const after = CREATED_AT + 2 * DAY;
    f.targetUser.timestamp = after;
    cancelHook(f.targetUser.crontabState!, 'cross-j-route:u-late');
    handleOrderbookSweepCrossJurisdictionEntityTx(f.env, f.targetUser, {
      type: 'orderbookSweepCrossJurisdiction',
      data: { orderId: 'u-late' },
    }, true);
    expect(f.targetUser.crossJurisdictionSwaps?.has('u-late')).toBe(true);

    expect(() => applyCommittedCrossJurisdictionAccountTxFollowup(
      f.targetUser,
      f.targetHubId,
      {
        type: 'cross_pull_close',
        data: {
          pullId: route.targetPull!.pullId,
          crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
          binary: '0x',
        },
      },
      outputs,
      after + 100,
      offers,
      accountTxs,
    )).not.toThrow();
  });

  test('P0-1C: Pair-breaking early Pull commit before sibling openingRefusal removes book order and closes leg', () => {
    // Case 1: Source Hub (bookOwner) committed zero-fill Pull early, then receives openingRefusal.
    const f1 = buildFixture('p0-1c-source-zero');
    const r1 = f1.resting('early-src');
    expect(crossJurisdictionBookOwnerRef(r1)).toBe(f1.sourceHubId);
    storeCrossJurisdictionRoute(f1.sourceHub, r1);
    putTestCrossPull(getTestAccountForWrite(f1.sourceHub, f1.sourceUserId), r1, 'source');
    installCrossJBook(f1.sourceHub, r1);
    expect(hasCrossJurisdictionBookOrder(f1.sourceHub, r1)).toBe(true);

    const res1 = handleRequestCrossJurisdictionClearEntityTx(f1.env, f1.sourceHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-src', openingRefusal: 'above-limit' },
    }, [], true, true);
    expect(hasCrossJurisdictionBookOrder(res1.newState, r1)).toBe(false);
    expect(res1.newState.crossJurisdictionSwaps?.get('early-src')?.status).toBe('cancelled');
    expect(res1.newState.crossJurisdictionSwaps?.get('early-src')?.openingRefusal).toBe('above-limit');
    expect(res1.accountTxs).toHaveLength(1);
    expect(res1.accountTxs![0]!.tx).toMatchObject({
      type: 'cross_pull_close',
      data: { pullId: r1.sourcePull!.pullId, binary: '0x' },
    });

    // Case 2a: Source Hub with partial fill + active Account removes book order and stays partially_filled (no deadlocked close).
    const f2 = buildFixture('p0-1c-source-filled');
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
    const res2 = handleRequestCrossJurisdictionClearEntityTx(f2.env, f2.sourceHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-src-fill', openingRefusal: 'above-limit' },
    }, [], true, true);
    expect(hasCrossJurisdictionBookOrder(res2.newState, r2)).toBe(false);
    expect(res2.newState.crossJurisdictionSwaps?.get('early-src-fill')?.status).toBe('partially_filled');
    expect(res2.newState.crossJurisdictionSwaps?.get('early-src-fill')?.cumulativeFillRatio).toBe(16_384);
    expect(res2.outputs).toEqual([]);
    expect(res2.accountTxs).toBeUndefined();

    // Case 2b: Source Hub with partial fill + disputed Account inside reveal window moves to clear_requested and wakes proposer.
    const f2d = buildFixture('p0-1c-source-filled-disputed');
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
    const res2d = handleRequestCrossJurisdictionClearEntityTx(f2d.env, f2d.sourceHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-src-fill-d', openingRefusal: 'above-limit' },
    }, [], true, true);
    expect(hasCrossJurisdictionBookOrder(res2d.newState, r2d)).toBe(false);
    expect(res2d.newState.crossJurisdictionSwaps?.get('early-src-fill-d')?.status).toBe('clear_requested');
    expect(res2d.outputs).toHaveLength(1);
    expect(res2d.accountTxs).toBeUndefined();

    // Case 2c (Grok P1 1c): Disputed Source Hub with partial fill when Target Hub owns book MUST wait for book removal.
    const f2t = buildFixture('p0-1c-source-filled-disputed-target-book', { sourceChainId: 8453, targetChainId: 1 });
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
    const res2t = handleRequestCrossJurisdictionClearEntityTx(f2t.env, f2t.sourceHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-src-fill-t', openingRefusal: 'above-limit' },
    }, [], true, true);
    expect(res2t.newState.crossJurisdictionSwaps?.get('early-src-fill-t')?.status).toBe('partially_filled');
    expect(res2t.outputs).toHaveLength(1);
    expect(res2t.outputs[0]).toMatchObject({
      entityId: f2t.targetHubId,
      entityTxs: [{ type: 'removeCrossJurisdictionBookOrder', data: { orderId: 'early-src-fill-t' } }],
    });
    expect(res2t.accountTxs).toBeUndefined();

    // Case 3: Target Hub committed Target Pull early, then receives openingRefusal -> cancelled + zero-close.
    const f3 = buildFixture('p0-1c-target');
    const r3 = f3.resting('early-tgt');
    storeCrossJurisdictionRoute(f3.targetHub, r3);
    putTestCrossPull(getTestAccountForWrite(f3.targetHub, f3.targetUserId), r3, 'target');
    const res3 = handleRequestCrossJurisdictionClearEntityTx(f3.env, f3.targetHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-tgt', openingRefusal: 'too-late' },
    }, [], true, true);
    expect(res3.newState.crossJurisdictionSwaps?.get('early-tgt')?.status).toBe('cancelled');
    expect(res3.newState.crossJurisdictionSwaps?.get('early-tgt')?.openingRefusal).toBe('too-late');
    expect(res3.outputs).toEqual([]);
    expect(res3.accountTxs).toHaveLength(1);
    expect(res3.accountTxs![0]!.tx).toMatchObject({
      type: 'cross_pull_close',
      data: { pullId: r3.targetPull!.pullId, binary: '0x' },
    });

    // Case 3b (Grok P1): Target Hub AS book owner with unfilled committed Pull + book row notifies Source Hub to close.
    const f3b = buildFixture('p0-1c-target-book', { sourceChainId: 8453, targetChainId: 1 });
    const r3b = f3b.resting('early-tgt-book');
    expect(crossJurisdictionBookOwnerRef(r3b)).toBe(f3b.targetHubId);
    storeCrossJurisdictionRoute(f3b.targetHub, r3b);
    putTestCrossPull(getTestAccountForWrite(f3b.targetHub, f3b.targetUserId), r3b, 'target');
    installCrossJBook(f3b.targetHub, r3b);
    const res3b = handleRequestCrossJurisdictionClearEntityTx(f3b.env, f3b.targetHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-tgt-book', openingRefusal: 'too-late' },
    }, [], true, true);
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

    // Case 4 (Grok P0): Target Hub with partial fill receiving openingRefusal MUST NOT cancel or zero-close.
    const f4 = buildFixture('p0-1c-target-filled');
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
    const res4 = handleRequestCrossJurisdictionClearEntityTx(f4.env, f4.targetHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'early-tgt-fill', openingRefusal: 'too-late' },
    }, [], true, true);
    expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.status).toBe('partially_filled');
    expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.openingRefusal).toBeUndefined();
    expect(res4.newState.crossJurisdictionSwaps?.get('early-tgt-fill')?.cumulativeFillRatio).toBe(16_384);
    expect(res4.accountTxs).toBeUndefined();
    expect(res4.outputs).toEqual([]);
  });

  test('Grok P0/P1 & Neon P1-2/P2-2: openingRefusal authority, Target zero-close routing, and book-owner sweep cleanup', () => {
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
    expectReject(() => handleRequestCrossJurisdictionClearEntityTx(
      f.env, f.targetHub, forgedClear, [], true, false,
    ), 'CROSS_J_OPENING_REFUSAL_RUNTIME_OUTPUT_REQUIRED');
    expectReject(() => handleRequestCrossJurisdictionClearEntityTx(
      f.env, f.targetHub, forgedClear, [], true,
    ), 'CROSS_J_OPENING_REFUSAL_RUNTIME_OUTPUT_REQUIRED');

    // Neon XHigh P1-2: lone Target zero-close travels alone iff Source User does not hold sourcePull.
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

    // Neon XHigh P2-2: book-owning Target Hub with admitted book order (!holdsPullOf) removes book row AND forgets route on sweep.
    const fBook = buildFixture('p2-2-book', { sourceChainId: 8453, targetChainId: 1 });
    const bookRoute = fBook.resting('book-unanswered');
    expect(crossJurisdictionBookOwnerRef(bookRoute)).toBe(fBook.targetHubId);
    storeCrossJurisdictionRoute(fBook.targetHub, bookRoute);
    installCrossJBook(fBook.targetHub, bookRoute);
    expect(hasCrossJurisdictionBookOrder(fBook.targetHub, bookRoute)).toBe(true);
    const after = crossJOpeningEnd(bookRoute) + DAY;
    fBook.targetHub.timestamp = after;
    fBook.env.state.timestamp = after;
    cancelHook(fBook.targetHub.crontabState!, 'cross-j-route:book-unanswered');
    handleOrderbookSweepCrossJurisdictionEntityTx(fBook.env, fBook.targetHub, {
      type: 'orderbookSweepCrossJurisdiction',
      data: { orderId: 'book-unanswered' },
    }, true);
    expect(hasCrossJurisdictionBookOrder(fBook.targetHub, bookRoute)).toBe(false);
    expect(fBook.targetHub.crossJurisdictionSwaps?.has('book-unanswered')).toBe(false);
  });

  test('P0-2: book-owner Target Hub keeps partially_filled route during sweep so removal ack still resolves', () => {
    const f = buildFixture('p0-2', { sourceChainId: 8453, targetChainId: 1 });
    const route = {
      ...f.resting('tgt-book'),
      status: 'partially_filled' as const,
      fillSeq: 1,
      cumulativeFillRatio: 10_000,
    };
    expect(crossJurisdictionBookOwnerRef(route)).toBe(f.targetHubId);
    storeCrossJurisdictionRoute(f.targetHub, route);

    // Must NOT be treated as an unanswered opening once partially filled.
    expect(isUnansweredHubOpening(f.targetHub, route)).toBe(false);

    const after = crossJOpeningEnd(route) + DAY;
    f.targetHub.timestamp = after;
    f.env.state.timestamp = after;
    cancelHook(f.targetHub.crontabState!, 'cross-j-route:tgt-book');
    handleOrderbookSweepCrossJurisdictionEntityTx(f.env, f.targetHub, {
      type: 'orderbookSweepCrossJurisdiction',
      data: { orderId: 'tgt-book' },
    }, true);
    expect(f.targetHub.crossJurisdictionSwaps?.has('tgt-book')).toBe(true);

    const removed = handleRemoveCrossJurisdictionBookOrderEntityTx(f.targetHub, {
      type: 'removeCrossJurisdictionBookOrder',
      data: { orderId: 'tgt-book' },
    }, { mutableFrameState: true });
    expect(removed.outputs).toHaveLength(1);
  });

  test('P1-3 & P2: clear rejects wrong participant, no-ops on clearing, and dedupes swap_cancel_request', () => {
    const f = buildFixture('p1-3');
    const route = f.resting('clr-role');
    storeCrossJurisdictionRoute(f.targetUser, route);
    storeCrossJurisdictionRoute(f.targetHub, route);
    expectReject(() => handleRequestCrossJurisdictionClearEntityTx(f.env, f.targetUser, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'clr-role', cancelRemainder: true },
    }, [], true), 'CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED');
    expectReject(() => handleRequestCrossJurisdictionClearEntityTx(f.env, f.targetHub, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'clr-role', cancelRemainder: true },
    }, [], true), 'CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED');

    // Source User: intent is unmaterialized and rejected; clearing is a no-op; staged/mempool swap_cancel_request dedupes.
    storeCrossJurisdictionRoute(f.sourceUser, f.intent('clr-intent'));
    expectReject(() => handleRequestCrossJurisdictionClearEntityTx(f.env, f.sourceUser, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'clr-intent', cancelRemainder: true },
    }, [], true), 'CROSS_J_CLEAR_INTENT_UNMATERIALIZED');

    storeCrossJurisdictionRoute(f.sourceUser, { ...route, status: 'clearing' });
    putTestCrossPull(getTestAccountForWrite(f.sourceUser, f.sourceHubId), route, 'source');
    const clr = handleRequestCrossJurisdictionClearEntityTx(f.env, f.sourceUser, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'clr-role', cancelRemainder: true },
    }, [], true);
    expect(clr.accountTxs).toEqual([]);

    storeCrossJurisdictionRoute(f.sourceUser, { ...route, status: 'clear_requested' });
    getTestAccountForWrite(f.sourceUser, f.sourceHubId).mempool = [
      { type: 'swap_cancel_request', data: { offerId: 'clr-role' } },
    ];
    const dup = handleRequestCrossJurisdictionClearEntityTx(f.env, f.sourceUser, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'clr-role', cancelRemainder: true },
    }, [], true);
    expect(dup.accountTxs).toEqual([]);

    // Same-frame staged swap_cancel_request dedupe (workers > 0 path).
    getTestAccountForWrite(f.sourceUser, f.sourceHubId).mempool = [];
    const prevStage = f.env.accountAuthorityEntityStage;
    f.env.accountAuthorityEntityStage = {
      stagedAccountTxs: (accountId: string) =>
        accountId === f.sourceHubId ? [{ type: 'swap_cancel_request', data: { offerId: 'clr-role' } }] : [],
    } as never;
    try {
      const stagedDup = handleRequestCrossJurisdictionClearEntityTx(f.env, f.sourceUser, {
        type: 'requestCrossJurisdictionClear',
        data: { orderId: 'clr-role', cancelRemainder: true },
      }, [], true);
      expect(stagedDup.accountTxs).toEqual([]);
    } finally {
      f.env.accountAuthorityEntityStage = prevStage;
    }

    // P3: non-integer tokenId rejected cleanly by peer-route.
    const badTokenRoute = {
      ...route,
      source: { ...route.source, tokenId: '1' as unknown as number },
    };
    expectReject(() => assertCrossJurisdictionRouteTokensKnown(badTokenRoute), 'CROSS_J_TOKEN_METADATA_UNAVAILABLE');
  });

  test('P1-4 & P1-5: USD-cap leaves intent unmaterialized, proposer skips over-cap without spinning/blocking, and register validates before mutating state', () => {
    const f = buildFixture('p1-4');
    const sourceHubAcc = getTestAccountForWrite(f.sourceHub, f.sourceUserId);
    const delta2 = createDefaultDelta(2);
    delta2.leftCreditLimit = 10n ** 30n;
    delta2.rightCreditLimit = 10n ** 30n;
    putTestAccountDelta(sourceHubAcc, delta2);

    // Configure USD quote authority on sourceHub with WETH (tokenId 2) at $2,500 so 3,000 WETH exceeds $6.5M cap.
    let book = createBook({ bucketWidthTicks: 10_000n, maxOrders: 16, stpPolicy: 0 });
    book = applyCommand(book, {
      kind: 0, ownerId: 'maker', orderId: 'ask', side: 1, tif: 0, postOnly: false,
      priceTicks: 25_000_000n, qtyLots: 1_000_000n,
    }).state;
    book = recordAcceptedUsdAskPrice(book, 25_000_000n);
    f.sourceHub.orderbookExt = {
      ...createOrderbookExtState({
        entityId: f.sourceHubId, name: 'risk', minTradeSize: 0n,
        spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
        referenceTokenId: 1,
      }),
      books: new Map([['1/2', book]]),
      hubProfile: {
        entityId: f.sourceHubId, name: 'risk', minTradeSize: 0n,
        spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
        referenceTokenId: 1, usdQuoteAuthorityEntityId: 'market-maker',
      },
    };
    const bigIntent = withCanonicalCrossJurisdictionRouteHash(f.intent('0000-cap', {
      source: { jurisdiction: jref(f.sourceJ), entityId: f.sourceUserId, counterpartyEntityId: f.sourceHubId, tokenId: 2, amount: 3_000n * 10n ** 18n },
      target: { jurisdiction: jref(f.targetJ), entityId: f.targetHubId, counterpartyEntityId: f.targetUserId, tokenId: 1, amount: 7_500_000_000_000n },
    }));
    const okIntent = withCanonicalCrossJurisdictionRouteHash(f.intent('zzzz-ok', {
      source: { jurisdiction: jref(f.sourceJ), entityId: f.sourceUserId, counterpartyEntityId: f.sourceHubId, tokenId: 1, amount: 1_000_000_000n },
      target: { jurisdiction: jref(f.targetJ), entityId: f.targetHubId, counterpartyEntityId: f.targetUserId, tokenId: 1, amount: 900_000_000n },
    }));
    storeCrossJurisdictionRoute(f.sourceHub, bigIntent);
    storeCrossJurisdictionRoute(f.sourceHub, okIntent);

    // Handler leaves over-cap route in 'intent' without emitting outputs (preserving cross-j-usd-cap.test.ts).
    const prepared = buildPreparedCrossJurisdictionRoute(bigIntent, { runtimeSeed: f.env.runtimeSeed!, now: CREATED_AT });
    const mat = handleMaterializeCrossJurisdictionSwapEntityTx(f.sourceHub, {
      type: 'materializeCrossJurisdictionSwap',
      data: { proposerSignerId: f.sourceHubSigner, route: prepared },
    }, { mutableFrameState: true });
    expect(mat.outputs).toEqual([]);
    expect(mat.newState.crossJurisdictionSwaps?.get('0000-cap')?.status).toBe('intent');

    // Proposer skips over-cap '0000-cap' without consuming room so 'zzzz-ok' materializes.
    f.env.state.timestamp = CREATED_AT;
    const replica = f.env.state.eReplicas.get(`${f.sourceHubId}:${f.sourceHubSigner}`)!;
    replica.state = f.sourceHub;
    const proposed = appendDefaultProposerCrossJMaterializations(f.env, replica, []);
    const materializedIds = proposed
      .filter((tx): tx is Extract<typeof tx, { type: 'materializeCrossJurisdictionSwap' }> => tx.type === 'materializeCrossJurisdictionSwap')
      .map(tx => tx.data.route.orderId);
    expect(materializedIds).toEqual(['zzzz-ok']);

    // Non-risk USD-cap config error (non-liquid referenceTokenId) rejects instead of plain Error.
    f.sourceHub.orderbookExt.hubProfile!.referenceTokenId = 2; // WETH is volatile, not liquid USD reference
    const badCapIntent = withCanonicalCrossJurisdictionRouteHash(f.intent('bad-cap-ref', {
      source: { jurisdiction: jref(f.sourceJ), entityId: f.sourceUserId, counterpartyEntityId: f.sourceHubId, tokenId: 2, amount: 10n ** 18n },
      target: { jurisdiction: jref(f.targetJ), entityId: f.targetHubId, counterpartyEntityId: f.targetUserId, tokenId: 1, amount: 2_500_000_000n },
    }));
    storeCrossJurisdictionRoute(f.sourceHub, badCapIntent);
    const badCapPrepared = buildPreparedCrossJurisdictionRoute(badCapIntent, { runtimeSeed: f.env.runtimeSeed!, now: CREATED_AT });
    expectReject(() => handleMaterializeCrossJurisdictionSwapEntityTx(f.sourceHub, {
      type: 'materializeCrossJurisdictionSwap',
      data: { proposerSignerId: f.sourceHubSigner, route: badCapPrepared },
    }, { mutableFrameState: true }), 'CROSS_J_BOOK_USD_CAP_ERROR');

    // P1-5: Source Hub register rejects invalid prepared route BEFORE mutating swaps or crontabState.
    const fReg = buildFixture('p1-5');
    const badPrepared = withCanonicalCrossJurisdictionRouteHash({
      ...fReg.resting('bad-reg'),
      sourcePull: { ...fReg.resting('bad-reg').sourcePull!, pullId: `0x${'cd'.repeat(32)}` },
    });
    expectReject(() => handleRegisterCrossJurisdictionSwapEntityTx(fReg.env, fReg.sourceHub, {
      type: 'registerCrossJurisdictionSwap',
      data: { route: badPrepared },
    }, { mutableFrameState: true }), 'CROSS_J_REGISTER_ROUTE_INVALID');
    expect(fReg.sourceHub.crossJurisdictionSwaps?.has('bad-reg')).toBe(false);
    expect(fReg.sourceHub.crontabState?.hooks.has('cross-j-route:bad-reg')).toBe(false);

    // Dual-leg self-swap rejected by register.
    const { routeHash: _dropHash, ...dualBase } = fReg.resting('dual-leg');
    const dualLeg = withCanonicalCrossJurisdictionRouteHash({
      ...dualBase,
      target: { ...dualBase.target, entityId: fReg.sourceHubId },
    });
    expectReject(() => handleRegisterCrossJurisdictionSwapEntityTx(fReg.env, fReg.sourceHub, {
      type: 'registerCrossJurisdictionSwap',
      data: { route: dualLeg },
    }, { mutableFrameState: true }), 'CROSS_J_REGISTER_DUAL_LEG_INVALID');
  });

  test('P1-6: admitCrossJurisdictionBookOrder refuses disputed or dispute_preparing Target Account', () => {
    const f = buildFixture('p1-6', { sourceChainId: 8453, targetChainId: 1 });
    const route = f.resting('tgt-disputed');
    storeCrossJurisdictionRoute(f.targetHub, route);

    for (const badStatus of ['dispute_preparing', 'disputed'] as const) {
      getTestAccountForWrite(f.targetHub, f.targetUserId).status = badStatus;
      const admitted = handleAdmitCrossJurisdictionBookOrderEntityTx(f.targetHub, {
        type: 'admitCrossJurisdictionBookOrder',
        data: { orderId: 'tgt-disputed' },
      }, { mutableFrameState: true });
      expect(admitted.swapOffersCreated).toEqual([]);
    }
  });

  test('P1-7: materialize clear blocks dispute_preparing or disputed past 1-day Source reveal window', () => {
    const f = buildFixture('p1-7');
    const base = f.resting('rev-freeze');
    const ratio = 16_384;
    const binary = buildCrossJurisdictionPullReveal(
      base,
      ratio,
      deriveCrossJurisdictionPrivateSeed(f.env.runtimeSeed!, base),
    ).binary;
    const clearingRoute: CrossJurisdictionSwapRoute = {
      ...base,
      status: 'clear_requested',
      fillSeq: 1,
      cumulativeFillRatio: ratio,
      executionSourceAmount: 250_000_000n,
      executionTargetAmount: 225_000_000n,
    };
    storeCrossJurisdictionRoute(f.sourceHub, clearingRoute);
    putTestCrossPull(getTestAccountForWrite(f.sourceHub, f.sourceUserId), base, 'source');

    getTestAccountForWrite(f.sourceHub, f.sourceUserId).status = 'dispute_preparing';
    expectReject(() => handleMaterializeCrossJurisdictionClearEntityTx(f.env, f.sourceHub, {
      type: 'materializeCrossJurisdictionClear',
      data: { orderId: 'rev-freeze', proposerSignerId: f.sourceHubSigner, binary },
    }, true), 'CROSS_J_CLEAR_MATERIALIZE_ACCOUNT_NOT_REVEALABLE');

    const acc = getTestAccountForWrite(f.sourceHub, f.sourceUserId);
    acc.status = 'disputed';
    acc.activeDispute = {
      disputeStartTimestamp: Math.floor(CREATED_AT / SEC),
      proofNonce: 1n,
      proposerIsLeft: false,
    } as never;
    f.sourceHub.timestamp = CREATED_AT + (RESPONSE_SECONDS + 1) * SEC;
    expectReject(() => handleMaterializeCrossJurisdictionClearEntityTx(f.env, f.sourceHub, {
      type: 'materializeCrossJurisdictionClear',
      data: { orderId: 'rev-freeze', proposerSignerId: f.sourceHubSigner, binary },
    }, true), 'CROSS_J_CLEAR_MATERIALIZE_ACCOUNT_NOT_REVEALABLE');
  });

  test('P2-8: duplicate orderId instructions in applyCrossJurisdictionOrderbookFills do not crash or double-emit', () => {
    const f = buildFixture('p2-8', { sourceChainId: 8453, targetChainId: 1 });
    const route = f.resting('dup-fill');
    storeCrossJurisdictionRoute(f.targetHub, route);
    installCrossJBook(f.targetHub, route);
    const outputs: EntityOutput[] = [];
    expect(() => applyCrossJurisdictionOrderbookFills(f.targetHub, [
      {
        offerId: 'dup-fill',
        route,
        fillSeq: 1,
        executionSourceAmount: 100_000_000n,
        executionTargetAmount: 90_000_000n,
        cancelRemainder: false,
      },
      {
        offerId: 'dup-fill',
        route,
        fillSeq: 2,
        executionSourceAmount: 200_000_000n,
        executionTargetAmount: 180_000_000n,
        cancelRemainder: false,
      },
    ], outputs, [])).not.toThrow();
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.entityTxs?.[0]).toMatchObject({
      type: 'crossJurisdictionFillNotice',
      data: {
        orderId: 'dup-fill',
        fillSeq: 2,
        cumulativeExecutionSourceAmount: 300_000_000n,
        cumulativeExecutionTargetAmount: 270_000_000n,
        cancelRemainder: false,
      },
    });
  });
});
