import { describe, expect, test } from 'bun:test';
import {
  commitBookOverlay,
  createBook,
  createOrderbookExtState,
  deriveSide,
  getBookOrder,
  getSwapLotScaleForDecimals,
  materializeCommittedRemainder,
  ORDERBOOK_PRICE_SCALE,
  replaceOrderbookPair,
  type BookState,
  type OrderbookExtState,
} from '../../../books/swap';
import { LIMITS } from '../../../config/constants';
import { applyCommittedSwapCancelsToOrderbook } from '../../../books/swap/cross-j/orderbook';
import { markWorkingOrderbookOffer, swapKey } from '../../../books/swap/swap-execution';
import { createDefaultDelta } from '../../../account/state/delta';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { lendingCovenantHash, LENDING_YEAR_MS } from '../../../protocol/dispute/lending-covenant';
import { buildHubConfig } from '../../../entity/tx/handlers/account/lifecycle/admin';
import { processOrderbookCancels } from '../../../entity/tx/handlers/account/orderbook/cancels';
import {
  buildCrossMarketOfferFromBookOrder,
  buildSameFillResolvePlan,
  deriveSameOrderbookMaterialization,
} from '../../../entity/tx/handlers/account/orderbook/helpers';
import { processOrderbookSwaps } from '../../../entity/tx/handlers/account/orderbook';
import {
  releasedDeferredSameOffers,
  releasedSamePairs,
} from '../../../entity/tx/handlers/account/orderbook/same/ack-resume';
import { materializeSameOffer, prepareSameOffer } from '../../../entity/tx/handlers/account/orderbook/same/admission';
import { sameMatchCapacity } from '../../../entity/tx/handlers/account/orderbook/same/capacity';
import {
  classifySameBookMaker,
  createSameOrderbookPass,
  hasPendingFrameTokenDebit,
  outboundDebit,
} from '../../../entity/tx/handlers/account/orderbook/same/pass';
import { storeCrossJurisdictionRoute } from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { applyCrossJurisdictionOrderbookFills } from '../../../entity/tx/handlers/cross-j/fill';
import type { EntityOutput, EntityState } from '../../../entity/types';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { buildPersistentBookOrderMap } from '../../../books/swap/book-overlay';
import {
  BOOK_PRICE_PAGE_CAPACITY,
  createBookPricePageTree,
} from '../../../books/swap/pages/page';
import { MAX_BOOK_PRICE_PAGE_SEQUENCE } from '../../../books/swap/pages/key';
import type { AccountReplica, AccountTx } from '../../../types/account';
import { buildFixture } from '../../cross-j/invariants/cross-j-order-fixture';
import {
  addr,
  entity,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  putTestAccountDelta,
  putTestAccountSwapOffer,
} from '../../helpers/cross-j';

const HUB = entity('22');
const ALICE = entity('1a');
const BOB = entity('33');
const BASE = 10n ** 18n; // 1 ETH @ 18 decimals
const QUOTE = 2_500_000_000n; // 2500 USDC @ 6 decimals
const PRICE = 2_500n * ORDERBOOK_PRICE_SCALE; // 2500.0 USDC per ETH
const TOKEN_REGISTRY = [
  { tokenId: 1, symbol: 'USDC', name: 'USD Coin', decimals: 6 },
  { tokenId: 2, symbol: 'ETH', name: 'Ether', decimals: 18 },
];

const makeExt = (entityId: string) => createOrderbookExtState({
  entityId,
  name: 'Hub',
  minTradeSize: 0n,
  spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  referenceTokenId: 1,
  usdQuoteAuthorityEntityId: entityId,
});

const setupHub = () => {
  const j = makeJurisdiction('ob-audit', 31_337, 'dd', 'ee');
  const domain = { chainId: j.chainId!, depositoryAddress: j.depositoryAddress! };
  const state = makeState(HUB, addr('44'), j);
  state.timestamp = 100_000;
  const ext = makeExt(HUB);
  state.orderbookExt = ext;
  const aliceAcc = makeAccount(HUB, ALICE, domain);
  const bobAcc = makeAccount(HUB, BOB, domain);
  for (const acc of [aliceAcc, bobAcc]) {
    putTestAccountDelta(acc, {
      ...createDefaultDelta(1),
      collateral: 100n * QUOTE,
      ondelta: 100n * QUOTE,
      leftCreditLimit: 100n * QUOTE,
      rightCreditLimit: 100n * QUOTE,
    });
    putTestAccountDelta(acc, {
      ...createDefaultDelta(2),
      collateral: 100n * BASE,
      ondelta: 100n * BASE,
      leftCreditLimit: 100n * BASE,
      rightCreditLimit: 100n * BASE,
    });
  }
  const accounts = openWritableEntityAccounts(state);
  accounts.set(ALICE, aliceAcc);
  accounts.set(BOB, bobAcc);
  return { state, ext, aliceAcc, bobAcc };
};

const makeOffer = (
  account: AccountReplica,
  offerId: string,
  giveTokenId: number,
  wantTokenId: number,
  giveAmount: bigint,
  wantAmount: bigint,
  priceTicks = PRICE,
) => {
  const makerIsLeft = account.state.rightEntity.toLowerCase() === HUB.toLowerCase();
  const fromEntity = account.state.leftEntity;
  const toEntity = account.state.rightEntity;
  return {
    offerId,
    makerIsLeft,
    fromEntity,
    toEntity,
    createdHeight: 1,
    giveTokenId,
    giveTokenDecimals: giveTokenId === 2 ? 18 : 6,
    giveAmount,
    wantTokenId,
    wantTokenDecimals: wantTokenId === 2 ? 18 : 6,
    wantAmount,
    maxFee: 0n,
    minNetReceive: wantAmount,
    priceTicks,
    timeInForce: 0 as const,
  };
};

const storeOffer = (account: AccountReplica, offer: ReturnType<typeof makeOffer>): void => {
  const { fromEntity: _from, toEntity: _to, ...stored } = offer;
  putTestAccountSwapOffer(account, stored);
};

const sameOffer = (input: Parameters<typeof markWorkingOrderbookOffer>[0]) => {
  const working = markWorkingOrderbookOffer(input);
  if (working.orderbookKind !== 'same-jurisdiction') throw new Error('Expected a same-jurisdiction offer');
  return working;
};

const makePass = (state: EntityState, ext: OrderbookExtState, accountTxs: Array<{ accountId: string; tx: AccountTx }> = []) =>
  createSameOrderbookPass({
    hubState: state,
    ext,
    sameAccountSwapOffers: [],
    tokenDecimals: new Map([[1, 6], [2, 18]]),
    anchoredTokenIds: new Set([1, 2]),
    minTradeSize: 0n,
    swapTakerFeeBps: 0,
    bookCache: new Map(),
    bookUpdates: [],
    accountTxs,
    queuedSwapResolutions: new Set(),
    stagedAccountTxs: () => [],
  });

const seedBookWithOrder = (
  ext: OrderbookExtState,
  pairId: string,
  accountId: string,
  offer: ReturnType<typeof makeOffer>,
): BookState => {
  const previous = ext.books.get(pairId);
  const current = previous ?? createBook({ bucketWidthTicks: 1n, maxOrders: 100, stpPolicy: 1 });
  const side = deriveSide(offer.giveTokenId, offer.wantTokenId);
  const baseDecimals = side === 1 ? offer.giveTokenDecimals : offer.wantTokenDecimals;
  const baseAmount = side === 1 ? offer.giveAmount : offer.wantAmount;
  const qtyLots = baseAmount / getSwapLotScaleForDecimals(baseDecimals);
  const ownerId = offer.makerIsLeft ? offer.fromEntity : offer.toEntity;
  const working = materializeCommittedRemainder(current, {
    orderId: swapKey(accountId, offer.offerId),
    ownerId,
    side,
    priceTicks: offer.priceTicks,
    qtyLots,
  });
  // An existing pair needs the overlay's touched keys to update its order index.
  const book = previous ? working : commitBookOverlay(working);
  replaceOrderbookPair(ext, pairId, book);
  return book;
};

describe('Wave 5D Same-J Orderbook & Swap audit regressions', () => {
  test('P1-1: lending_rate blocks pendingFrame token debit and reserves demand coupon increase in sameMatchCapacity', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    const hubIsLeft = aliceAcc.state.leftEntity.toLowerCase() === HUB.toLowerCase();
    const positionId = 'lend-demand-1';
    const covenant = {
      kind: 'demand' as const,
      tokenId: 1,
      creditorIsLeft: !hubIsLeft,
      principal: 100n * QUOTE,
      interestBps: 100,
      openedAt: 1_000,
      accruedAt: 1_000,
      accruedInterest: 0n,
      interestRemainder: 0n,
      termMs: LENDING_YEAR_MS,
      lateMs: 0,
    };
    aliceAcc.state.subcontracts = PersistentAccountStateMap.fromEntries('subcontracts', [[positionId, covenant]]);
    const rateTx: AccountTx = {
      type: 'lending_rate',
      data: {
        positionId,
        hubEntityId: HUB,
        lenderEntityId: ALICE,
        tokenId: 1,
        claimHash: lendingCovenantHash(covenant),
        interestBps: 10_000, // 100% coupon jump -> consumes all spare projected room
      },
    };
    expect(outboundDebit(rateTx)).toEqual({ tokenId: 1, amount: 0n });

    // pendingFrame debit check blocks matching on token 1 while lending_rate awaits ACK.
    aliceAcc.pendingFrame = { ...aliceAcc.currentFrame, accountTxs: [rateTx] };
    expect(hasPendingFrameTokenDebit(aliceAcc, 1)).toBe(true);
    expect(hasPendingFrameTokenDebit(aliceAcc, 2)).toBe(false);

    // mempool lending_rate reserves coupon expansion against projectedRisk in sameMatchCapacity.
    delete aliceAcc.pendingFrame;
    aliceAcc.mempool = [rateTx];
    // Size Hub's token 1 capacity (Right side => ondelta: 0n) to cover principal + old 1% interest + small slack,
    // NOT principal + 100% new coupon jump.
    putTestAccountDelta(aliceAcc, {
      ...createDefaultDelta(1),
      collateral: 105n * QUOTE,
      ondelta: 0n,
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
    });
    const askOffer = makeOffer(aliceAcc, 'ask-1', 2, 1, BASE, QUOTE, PRICE);
    const bidOffer = makeOffer(bobAcc, 'bid-1', 1, 2, QUOTE, BASE, PRICE);
    // Leave askOffer outside aliceAcc.state.swapOffers (like an unstored/new offer) so subDelta > 0n
    // directly exercises the queued lending_rate coupon reservation rather than shrinking an existing obligation.
    storeOffer(bobAcc, bidOffer);
    const book = seedBookWithOrder(ext, '1/2', ALICE, askOffer);
    const maker = getBookOrder(book, swapKey(ALICE, askOffer.offerId))!;
    const pass = makePass(state, ext);
    pass.orderbookOfferMeta.set(swapKey(ALICE, askOffer.offerId), { ...askOffer, accountId: ALICE });
    pass.orderbookOfferMeta.set(swapKey(BOB, bidOffer.offerId), { ...bidOffer, accountId: BOB });
    const admit = sameMatchCapacity(pass);
    expect(admit(maker, swapKey(BOB, bidOffer.offerId), PRICE, 1n, false)).toBe('cancel-maker');

    // Malformed / out-of-range interestBps values must neither throw RangeError nor over-reserve capacity.
    for (const badBps of [Number.NaN, 1.5, 20_000, -1]) {
      const badRateTx: AccountTx = {
        type: 'lending_rate',
        data: {
          ...rateTx.data,
          interestBps: badBps,
        },
      };
      aliceAcc.mempool = [badRateTx];
      const badPass = makePass(state, ext);
      badPass.orderbookOfferMeta.set(swapKey(ALICE, askOffer.offerId), { ...askOffer, accountId: ALICE });
      badPass.orderbookOfferMeta.set(swapKey(BOB, bidOffer.offerId), { ...bidOffer, accountId: BOB });
      expect(() => sameMatchCapacity(badPass)(maker, swapKey(BOB, bidOffer.offerId), PRICE, 1n, false)).not.toThrow();
      expect(sameMatchCapacity(badPass)(maker, swapKey(BOB, bidOffer.offerId), PRICE, 1n, false)).toBe('fill');
    }
  });

  test('P1-2: syncPassQueuedDebits falls back to pass.orderbookOfferMeta for accountOutputVerified offers', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    // Hub has exactly 1 QUOTE outCapacity on Alice for token 1.
    putTestAccountDelta(aliceAcc, {
      ...createDefaultDelta(1),
      collateral: 0n,
      ondelta: 0n,
      offdelta: aliceAcc.state.leftEntity.toLowerCase() === HUB.toLowerCase() ? QUOTE : -QUOTE,
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
    });
    // O1 is NOT stored in aliceAcc.state.swapOffers (simulates accountOutputVerified offer before TS mirror).
    const o1 = makeOffer(aliceAcc, 'o1', 2, 1, BASE, QUOTE, PRICE);
    const o2 = makeOffer(aliceAcc, 'o2', 2, 1, BASE, QUOTE, PRICE);
    const bid = makeOffer(bobAcc, 'bid', 1, 2, QUOTE, BASE, PRICE);
    storeOffer(aliceAcc, o2);
    storeOffer(bobAcc, bid);
    const book = seedBookWithOrder(ext, '1/2', ALICE, o2);
    const maker = getBookOrder(book, swapKey(ALICE, o2.offerId))!;
    // Same-pass swap_resolve already queued for O1.
    const pass = makePass(state, ext, [{
      accountId: ALICE,
      tx: {
        type: 'swap_resolve',
        data: {
          offerId: o1.offerId,
          expectedRestingGiveAmount: BASE,
          feeAmount: 0n,
          giveTokenId: 2,
          giveAmount: BASE,
          wantTokenId: 1,
          wantAmount: QUOTE,
          cancelRemainder: true,
        },
      },
    }]);
    pass.orderbookOfferMeta.set(swapKey(ALICE, o1.offerId), { ...o1, accountId: ALICE, accountOutputVerified: true });
    pass.orderbookOfferMeta.set(swapKey(ALICE, o2.offerId), { ...o2, accountId: ALICE });
    pass.orderbookOfferMeta.set(swapKey(BOB, bid.offerId), { ...bid, accountId: BOB });
    const admit = sameMatchCapacity(pass);
    expect(admit(maker, swapKey(BOB, bid.offerId), PRICE, 1n, false)).toBe('cancel-maker');
  });

  test('P1-3: crossing taker is deferred on awaitsTokenDebit while non-crossing maker still rests; ack-resume respects settlement', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask-rest', 2, 1, BASE, QUOTE, PRICE);
    storeOffer(aliceAcc, ask);
    seedBookWithOrder(ext, '1/2', ALICE, ask);

    // Bob has pendingFrame debiting token 2 (his wantTokenId).
    bobAcc.pendingFrame = {
      ...bobAcc.currentFrame,
      accountTxs: [{ type: 'set_credit_limit', data: { tokenId: 2, amount: 0n } }],
    };
    const crossingBid = makeOffer(bobAcc, 'bid-cross', 1, 2, QUOTE, BASE, PRICE);
    storeOffer(bobAcc, crossingBid);
    const pass = makePass(state, ext);
    const matCross = materializeSameOffer(pass, sameOffer({ ...crossingBid, accountId: BOB }));
    expect(matCross).not.toBeNull();
    // Crossing taker is deferred cleanly with zero swap_resolve cancel queued.
    expect(prepareSameOffer(pass, matCross!)).toBeNull();
    expect(pass.accountTxs).toEqual([]);

    // Non-crossing bid (price within band but below ask) still rests on the book suspended until ACK.
    const restPrice = 2_400n * ORDERBOOK_PRICE_SCALE;
    const restQuote = 2_400_000_000n;
    const restingBid = makeOffer(bobAcc, 'bid-noncross', 1, 2, restQuote, BASE, restPrice);
    storeOffer(bobAcc, restingBid);
    const matRest = materializeSameOffer(pass, sameOffer({ ...restingBid, accountId: BOB }));
    expect(matRest).not.toBeNull();
    expect(prepareSameOffer(pass, matRest!)).not.toBeNull();

    // releasedDeferredSameOffers skips offers when pendingFrame debits wantTokenId or settlement is queued.
    const before = setupHub();
    storeOffer(before.bobAcc, crossingBid);
    storeOffer(before.bobAcc, restingBid);
    const ack = new Map([[BOB, bobAcc.pendingFrame.stateHash]]);
    expect(releasedDeferredSameOffers(before.state, state, ack)).toEqual([]);
    delete bobAcc.pendingFrame;
    const transition: AccountTx = { type: 'settle_transition', data: { kind: 'clear', revision: 1, workspaceHash: entity('ab') } };
    expect(releasedDeferredSameOffers(before.state, state, ack, () => [transition])).toEqual([]);
    expect(releasedDeferredSameOffers(before.state, state, ack).map(o => o.offerId)).toContain('bid-cross');
  });

  test('P1-4: pendingFrameWithdrawn wakes releasedSamePairs and releasedDeferredSameOffers', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask', 2, 1, BASE, QUOTE, PRICE);
    const bid = makeOffer(bobAcc, 'bid', 1, 2, QUOTE, BASE, PRICE);
    storeOffer(aliceAcc, ask);
    storeOffer(bobAcc, bid);
    seedBookWithOrder(ext, '1/2', ALICE, ask);
    seedBookWithOrder(ext, '1/2', BOB, bid);

    const before = setupHub();
    storeOffer(before.bobAcc, bid);
    before.bobAcc.pendingFrame = {
      ...bobAcc.currentFrame,
      stateHash: entity('fa'),
      accountTxs: [{ type: 'set_credit_limit', data: { tokenId: 2, amount: 0n } }],
    };
    const withdrawn = new Map([[BOB, '']]);
    expect(releasedSamePairs(before.state, state, new Map([[BOB, entity('fb')]]))).toEqual([]);
    expect(releasedSamePairs(before.state, state, withdrawn)).toEqual(['1/2']);

    const deferred = makeOffer(bobAcc, 'bid-def', 1, 2, QUOTE, BASE, PRICE);
    storeOffer(before.bobAcc, deferred);
    storeOffer(bobAcc, deferred);
    expect(releasedDeferredSameOffers(before.state, state, withdrawn).map(o => o.offerId)).toEqual(['bid-def']);
  });

  test('P2-1: priceTicks <= 0n returns typed invalid-order reject and fillPct uses exact BigInt', () => {
    const { aliceAcc } = setupHub();
    const badPriceOffer = makeOffer(aliceAcc, 'bad-price', 2, 1, BASE, QUOTE, 0n);
    const mat = deriveSameOrderbookMaterialization(sameOffer({ ...badPriceOffer, accountId: ALICE }), 0n, new Set([1, 2]));
    expect(mat.kind).toBe('reject');
    if (mat.kind === 'reject') expect(mat.reason).toBe('invalid-order:1000000:0');

    const negPriceOffer = makeOffer(aliceAcc, 'neg-price', 2, 1, BASE, QUOTE, -5n);
    const matNeg = deriveSameOrderbookMaterialization(sameOffer({ ...negPriceOffer, accountId: ALICE }), 0n, new Set([1, 2]));
    expect(matNeg.kind).toBe('reject');
    if (matNeg.kind === 'reject') expect(matNeg.reason).toBe('invalid-order:1000000:-5');

    // Huge BigInt precision test for fillPct (above Number.MAX_SAFE_INTEGER).
    const bigBase = 2n * 10n ** 24n;
    const bigLots = bigBase / getSwapLotScaleForDecimals(18);
    const bigQuote = (bigBase / BASE) * QUOTE;
    const bigOffer = makeOffer(aliceAcc, 'big', 2, 1, bigBase, bigQuote, PRICE);
    const book = createBook({ bucketWidthTicks: 1n, maxOrders: 10, stpPolicy: 1 });
    const plan = buildSameFillResolvePlan({
      namespacedOrderId: swapKey(ALICE, bigOffer.offerId),
      fill: { filledLots: bigLots / 2n, originalLots: bigLots, weightedCost: (bigLots / 2n) * PRICE },
      currentNamespacedOrderId: entity('ff'),
      offer: { ...bigOffer, accountId: ALICE },
      book,
      bookKey: '1/2',
      takerFeeBps: 0,
    });
    expect(plan.fillPct).toBe('50.0');
  });

  test('P2-2: buildHubConfig rejects swapTakerFeeBps=10000 and processOrderbookSwaps clamps raw 10000 to 9999', () => {
    expect(() => buildHubConfig(undefined, { swapTakerFeeBps: 10_000 })).toThrow(FailureDispositionError);
    expect(() => buildHubConfig(undefined, { swapTakerFeeBps: 10_000 })).toThrow('HUB_CONFIG_SWAP_TAKER_FEE_BPS_INVALID:10000');

    const { state, ext, aliceAcc, bobAcc } = setupHub();
    state.hubRebalanceConfig = { ...buildHubConfig(undefined, { swapTakerFeeBps: 9_999 }).config, swapTakerFeeBps: 10_000 };
    const ask = makeOffer(aliceAcc, 'ask', 2, 1, BASE, QUOTE, PRICE);
    const takerFee = (BASE * 9_999n) / 10_000n;
    const bid = { ...makeOffer(bobAcc, 'bid', 1, 2, QUOTE, BASE, PRICE), maxFee: takerFee, minNetReceive: BASE - takerFee };
    storeOffer(aliceAcc, ask);
    storeOffer(bobAcc, bid);
    seedBookWithOrder(ext, '1/2', ALICE, ask);
    // Clamped 9999 bps succeeds instead of throwing SwapNetAuthorizationError on 10000 bps.
    const res = processOrderbookSwaps(state, [sameOffer({ ...bid, accountId: BOB })], { tokenRegistry: TOKEN_REGISTRY });
    expect(res.accountTxs.filter(t => t.tx.type === 'swap_resolve' && t.tx.data.giveAmount > 0n)).toHaveLength(2);
  });

  test('P2-4: processOrderbookCancels and classifySameBookMaker handle disputed Accounts at 0 headroom without queueing swap_resolve', () => {
    const { state, ext, aliceAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask-disp', 2, 1, BASE, QUOTE, PRICE);
    storeOffer(aliceAcc, ask);
    const book = seedBookWithOrder(ext, '1/2', ALICE, ask);
    aliceAcc.status = 'disputed';
    // Fill mempool so remaining headroom is 0.
    aliceAcc.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => ({
      type: 'direct_payment' as const,
      data: { route: [ALICE, HUB], fromEntityId: ALICE, toEntityId: HUB, tokenId: 1, amount: 1n, deliveryMode: 'direct' as const },
    }));
    const pass = makePass(state, ext);
    expect(classifySameBookMaker(pass, '1/2', getBookOrder(book, swapKey(ALICE, ask.offerId))!)).toBe('cancel');

    const cancelled = processOrderbookCancels(state, [{ accountId: ALICE, offerId: ask.offerId }]);
    expect(cancelled.accountTxs).toEqual([]);
    expect(cancelled.bookUpdates).toHaveLength(1);
    expect(cancelled.bookUpdates[0]!.book.orders.size).toBe(0);
  });

  // Counterexample: the queue to a peer is nearly full, and the peer signs one frame with 10,000 cancels of one offer.
  test('repeated cancels of one offer walk the queue of its Account once and queue one end', () => {
    const { state, ext, aliceAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask', 2, 1, BASE, QUOTE, PRICE);
    storeOffer(aliceAcc, ask);
    seedBookWithOrder(ext, '1/2', ALICE, ask);
    let reads = 0;
    const row = { get type() { reads += 1; return 'add_delta'; }, data: { tokenId: 1 } } as unknown as AccountTx;
    for (const { rows, ends } of [{ rows: LIMITS.ACCOUNT_MEMPOOL_SIZE, ends: 0 }, { rows: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1, ends: 1 }]) {
      reads = 0;
      aliceAcc.mempool = Array.from({ length: rows }, () => row);
      const { accountTxs } = processOrderbookCancels(state, Array.from({ length: 1_000 }, () => ({ accountId: ALICE, offerId: ask.offerId })));
      expect(accountTxs.map(({ tx }) => tx.type)).toEqual(Array.from({ length: ends }, () => 'swap_resolve' as const));
      expect(reads).toBeLessThanOrEqual(4 * rows);
    }
  });

  for (const sourceOwnsBook of [true, false]) {
    const owner = sourceOwnsBook ? 'source' : 'target';
    test(`P2-5: the ${owner} Hub closes only the unplaceable remainder after two fills`, () => {
      const f = buildFixture(`book-exhausted-${owner}`, sourceOwnsBook ? {} : { sourceChainId: 8453, targetChainId: 1 });
      const state = sourceOwnsBook ? f.sourceHub : f.targetHub;
      const ext = makeExt(state.entityId);
      state.orderbookExt = ext;
      const route = f.resting('exhausted');
      // Keep the instruction's execution snapshot independent of the working route.
      storeCrossJurisdictionRoute(state, { ...route });
      const accountId = route.source.entityId;
      const orderId = swapKey(accountId, route.orderId);
      const { side, priceTicks, pairId } = buildCrossMarketOfferFromBookOrder(state, orderId)!;
      const slots = Array.from({ length: BOOK_PRICE_PAGE_CAPACITY }, (_, i) => ({
        orderId: swapKey(accountId, `fill-${i}`),
        ownerId: accountId,
        qtyLots: 1n,
        seq: i + 1,
      }));
      const pages = createBookPricePageTree().updated(
        { priceTicks, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE },
        { headSlot: 0, nextSlot: slots.length, liveCount: slots.length, totalQtyLots: BigInt(slots.length), slots },
      );
      const fullBook: BookState = {
        ...createBook({ bucketWidthTicks: 1n, maxOrders: 100, stpPolicy: 1 }),
        orders: buildPersistentBookOrderMap(slots.map((slot, pageSlot) => [
          slot.orderId,
          { ...slot, side, priceTicks, pageSlot, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE },
        ] as const)),
        bidPages: side === 0 ? pages : createBookPricePageTree(),
        askPages: side === 1 ? pages : createBookPricePageTree(),
        nextSeq: slots.length + 1,
      };
      replaceOrderbookPair(ext, pairId, fullBook);
      const rootBefore = pages.rootHash();
      const outputs: EntityOutput[] = [];
      const fill = { accountId, orderId, offerId: route.orderId, route, cancelRemainder: false };
      applyCrossJurisdictionOrderbookFills(state, [
        { ...fill, fillSeq: 1, executionSourceAmount: 100_000_000n, executionTargetAmount: 90_000_000n },
        { ...fill, fillSeq: 2, executionSourceAmount: 200_000_000n, executionTargetAmount: 180_000_000n },
      ], outputs, []);

      const book = ext.books.get(pairId)!;
      expect((side === 0 ? book.bidPages : book.askPages).rootHash()).toBe(rootBefore);
      expect(getBookOrder(book, orderId)).toBeNull();
      expect(state.crossJurisdictionSwaps?.get(route.orderId)).toMatchObject({
        status: 'clear_requested',
        fillSeq: 2,
        executionSourceAmount: 200_000_000n,
        executionTargetAmount: 180_000_000n,
      });
      const txs = outputs.flatMap(output => output.entityTxs ?? []);
      if (sourceOwnsBook) {
        expect(outputs.map(output => output.entityId)).toEqual([f.sourceHubId]);
        expect(txs).toEqual([
          { type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: true } },
        ]);
      } else {
        const notice = (fillSeq: number, source: bigint, target: bigint, cancelRemainder: boolean) => ({
          type: 'crossJurisdictionFillNotice',
          data: {
            orderId: route.orderId,
            fillSeq,
            cumulativeExecutionSourceAmount: source,
            cumulativeExecutionTargetAmount: target,
            cancelRemainder,
          },
        });
        expect(outputs.map(output => output.entityId)).toEqual([f.sourceHubId, f.sourceHubId]);
        expect(txs).toEqual([
          notice(1, 100_000_000n, 90_000_000n, false),
          notice(2, 200_000_000n, 180_000_000n, true),
        ]);
      }
    });
  }

  test('P3-1: committed cancels accept mixed-case account IDs', () => {
    const { state, ext, aliceAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask-case', 2, 1, BASE, QUOTE, PRICE);
    seedBookWithOrder(ext, '1/2', ALICE, ask);
    const mixedAlice = `0x${ALICE.slice(2).toUpperCase()}`;
    const touched = applyCommittedSwapCancelsToOrderbook(state, [{ accountId: mixedAlice, offerId: ask.offerId }]);
    expect(touched).toEqual(['1/2']);
    expect(getBookOrder(ext.books.get('1/2')!, swapKey(ALICE, ask.offerId))).toBeNull();
  });
});
