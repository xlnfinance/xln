import { describe, expect, test } from 'bun:test';
import {
  commitBookOverlay,
  createBook,
  deriveSide,
  forkBookState,
  getBookOrder,
  getSwapLotScaleForDecimals,
  materializeCommittedRemainder,
  ORDERBOOK_PRICE_SCALE,
  replaceOrderbookPair,
  type BookState,
  type OrderbookExtState,
} from '../../../books/swap';
import { buildPreparedCrossJurisdictionRoute } from '../../../extensions/cross-j';
import { applyCommittedSwapCancelsToOrderbook } from '../../../books/swap/cross-j/orderbook';
import { markWorkingOrderbookOffer, swapKey } from '../../../books/swap/swap-execution';
import { createDefaultDelta } from '../../../account/state/delta';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { lendingCovenantHash, LENDING_YEAR_MS } from '../../../protocol/dispute/lending-covenant';
import { buildHubConfig } from '../../../entity/tx/handlers/account/lifecycle/admin';
import { processOrderbookCancels } from '../../../entity/tx/handlers/account/orderbook/cancels';
import {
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
import { updateBookOrderForProgress } from '../../../entity/tx/handlers/cross-j/book-order';
import { applyCrossJurisdictionOrderbookFills } from '../../../entity/tx/handlers/cross-j/fill';
import type { EntityOutput } from '../../../entity/types';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { buildPersistentBookOrderMap } from '../../../books/swap/book-overlay';
import {
  BOOK_PRICE_PAGE_CAPACITY,
  createBookPricePageTree,
} from '../../../books/swap/pages/page';
import { MAX_BOOK_PRICE_PAGE_SEQUENCE } from '../../../books/swap/pages/key';
import type { EntityState } from '../../../entity/types';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import {
  addr,
  entity,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  putTestAccountDelta,
} from '../../helpers/cross-j';
import {
  buildCrossJurisdictionMarketOffer,
  crossJurisdictionRouteOffer,
} from '../../../extensions/cross-j/orderbook';
import { normalizeSwapOfferForOrderbook } from '../../../books/swap/swap-execution';
import {
  EntityCollectionCandidateMap,
  PersistentEntityCollectionMap,
} from '../../../entity/state/persistent-collection-map';
import { cloneCrossJurisdictionRoute } from '../../../extensions/cross-j';

const HUB = entity('22');
const ALICE = entity('11');
const BOB = entity('33');
const BASE = 10n ** 18n; // 1 ETH @ 18 decimals
const QUOTE = 2_500_000_000n; // 2500 USDC @ 6 decimals
const PRICE = 2_500n * ORDERBOOK_PRICE_SCALE; // 2500.0 USDC per ETH
const TOKEN_REGISTRY = [
  { tokenId: 1, symbol: 'USDC', name: 'USD Coin', decimals: 6 },
  { tokenId: 2, symbol: 'ETH', name: 'Ether', decimals: 18 },
];

const makeExt = (books = new Map<string, BookState>()): OrderbookExtState => ({
  hubProfile: {
    entityId: HUB,
    name: 'Hub',
    minTradeSize: 0n,
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: HUB,
  },
  books,
  orderPairs: new Map(),
  pairDimensions: new Map(),
  referrals: new Map(),
});

const setupHub = () => {
  const j = makeJurisdiction('ob-audit', 31_337, 'dd', 'ee');
  const domain = { chainId: j.chainId!, depositoryAddress: j.depositoryAddress! };
  const state = makeState(HUB, addr('44'), j);
  state.timestamp = 100_000;
  state.profile = { ...state.profile, isHub: true } as typeof state.profile;
  state.orderbookExt = makeExt();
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
  state.accounts = accounts;
  return { state, ext: state.orderbookExt as OrderbookExtState, aliceAcc, bobAcc, domain };
};

const makeOffer = (
  account: AccountReplica,
  offerId: string,
  giveTokenId: number,
  wantTokenId: number,
  giveAmount: bigint,
  wantAmount: bigint,
  priceTicks = PRICE,
  timeInForce: 'GTC' | 'IOC' | 'FOK' = 'GTC',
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
    timeInForce,
  };
};

const storeOffer = (account: AccountReplica, offer: ReturnType<typeof makeOffer>): void => {
  account.state.swapOffers = account.state.swapOffers.updated(offer.offerId, {
    offerId: offer.offerId,
    makerIsLeft: offer.makerIsLeft,
    createdHeight: offer.createdHeight,
    giveTokenId: offer.giveTokenId,
    giveTokenDecimals: offer.giveTokenDecimals,
    giveAmount: offer.giveAmount,
    wantTokenId: offer.wantTokenId,
    wantTokenDecimals: offer.wantTokenDecimals,
    wantAmount: offer.wantAmount,
    maxFee: offer.maxFee,
    minNetReceive: offer.minNetReceive,
    priceTicks: offer.priceTicks,
    timeInForce: offer.timeInForce,
  });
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
  account: AccountReplica,
  accountId: string,
  offer: ReturnType<typeof makeOffer>,
): BookState => {
  let book = forkBookState(ext.books.get(pairId) ?? createBook({ bucketWidthTicks: 1n, maxOrders: 100, stpPolicy: 1 }));
  const side = deriveSide(offer.giveTokenId, offer.wantTokenId);
  const baseDecimals = side === 1 ? offer.giveTokenDecimals : offer.wantTokenDecimals;
  const baseAmount = side === 1 ? offer.giveAmount : offer.wantAmount;
  const qtyLots = baseAmount / getSwapLotScaleForDecimals(baseDecimals);
  const ownerId = offer.makerIsLeft ? offer.fromEntity : offer.toEntity;
  book = commitBookOverlay(materializeCommittedRemainder(book, {
    orderId: swapKey(accountId, offer.offerId),
    ownerId,
    side,
    priceTicks: offer.priceTicks,
    qtyLots,
  }));
  replaceOrderbookPair(ext, pairId, book);
  return book;
};

describe('Wave 5D Same-J Orderbook & Swap audit regressions', () => {
  test('P1-1: lending_rate blocks pendingFrame token debit and reserves demand coupon increase in sameMatchCapacity', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    const hubIsLeft = aliceAcc.state.leftEntity.toLowerCase() === HUB.toLowerCase();
    const covenant = {
      kind: 'demand' as const,
      positionId: 'lend-demand-1',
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
    aliceAcc.state.subcontracts = PersistentAccountStateMap.fromEntries('subcontracts', [[covenant.positionId, covenant]]);
    const rateTx: AccountTx = {
      type: 'lending_rate',
      data: {
        positionId: covenant.positionId,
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
    aliceAcc.pendingFrame = undefined;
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
    const book = seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, askOffer);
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
    const book = seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, o2);
    const maker = getBookOrder(book, swapKey(ALICE, o2.offerId))!;
    // Same-pass swap_resolve already queued for O1.
    const pass = makePass(state, ext, [{
      accountId: ALICE,
      tx: {
        type: 'swap_resolve',
        data: {
          offerId: o1.offerId,
          giveTokenId: 2,
          giveAmount: BASE,
          wantTokenId: 1,
          wantAmount: QUOTE,
          cancelRemainder: true,
        },
      },
    }]);
    pass.orderbookOfferMeta.set(swapKey(ALICE, o1.offerId), { ...o1, accountId: ALICE });
    pass.orderbookOfferMeta.set(swapKey(ALICE, o2.offerId), { ...o2, accountId: ALICE });
    pass.orderbookOfferMeta.set(swapKey(BOB, bid.offerId), { ...bid, accountId: BOB });
    const admit = sameMatchCapacity(pass);
    expect(admit(maker, swapKey(BOB, bid.offerId), PRICE, 1n, false)).toBe('cancel-maker');
  });

  test('P1-3: crossing taker is deferred on awaitsTokenDebit while non-crossing maker still rests; ack-resume respects settlement', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask-rest', 2, 1, BASE, QUOTE, PRICE);
    storeOffer(aliceAcc, ask);
    seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, ask);

    // Bob has pendingFrame debiting token 2 (his wantTokenId).
    bobAcc.pendingFrame = {
      ...bobAcc.currentFrame,
      accountTxs: [{ type: 'set_credit_limit', data: { tokenId: 2, amount: 0n } }],
    };
    const crossingBid = markWorkingOrderbookOffer({ ...makeOffer(bobAcc, 'bid-cross', 1, 2, QUOTE, BASE, PRICE), accountId: BOB });
    storeOffer(bobAcc, crossingBid);
    const pass = makePass(state, ext);
    const matCross = materializeSameOffer(pass, crossingBid);
    expect(matCross).not.toBeNull();
    // Crossing taker is deferred cleanly with zero swap_resolve cancel queued.
    expect(prepareSameOffer(pass, matCross!)).toBeNull();
    expect(pass.accountTxs).toEqual([]);

    // Non-crossing bid (price within band but below ask) still rests on the book suspended until ACK.
    const restPrice = 2_400n * ORDERBOOK_PRICE_SCALE;
    const restQuote = 2_400_000_000n;
    const restingBid = markWorkingOrderbookOffer({ ...makeOffer(bobAcc, 'bid-noncross', 1, 2, restQuote, BASE, restPrice), accountId: BOB });
    storeOffer(bobAcc, restingBid);
    const matRest = materializeSameOffer(pass, restingBid);
    expect(matRest).not.toBeNull();
    expect(prepareSameOffer(pass, matRest!)).not.toBeNull();

    // releasedDeferredSameOffers skips offers when pendingFrame debits wantTokenId or settlement is queued.
    const afterState: EntityState = { ...state, accounts: new Map([[ALICE, aliceAcc], [BOB, bobAcc]]) };
    const beforeState: EntityState = { ...state, accounts: new Map([[ALICE, aliceAcc], [BOB, bobAcc]]) };
    expect(releasedDeferredSameOffers(beforeState, afterState, new Map([[BOB, '']]))).toEqual([]);
    bobAcc.pendingFrame = undefined;
    expect(releasedDeferredSameOffers(beforeState, afterState, new Map([[BOB, '']])).map(o => o.offerId)).toContain('bid-cross');
  });

  test('P1-4: pendingFrameWithdrawn wakes releasedSamePairs and releasedDeferredSameOffers', () => {
    const { state, ext, aliceAcc, bobAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask', 2, 1, BASE, QUOTE, PRICE);
    const bid = makeOffer(bobAcc, 'bid', 1, 2, QUOTE, BASE, PRICE);
    storeOffer(aliceAcc, ask);
    storeOffer(bobAcc, bid);
    seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, ask);
    seedBookWithOrder(ext, '1/2', bobAcc, BOB, bid);

    const prevBob: AccountReplica = {
      ...bobAcc,
      pendingFrame: { ...bobAcc.currentFrame, stateHash: entity('fa'), accountTxs: [{ type: 'direct_payment', data: { fromEntityId: BOB, toEntityId: HUB, tokenId: 2, amount: 1n, deliveryMode: 'direct' } }] },
    };
    const currBob: AccountReplica = { ...bobAcc, pendingFrame: undefined };
    const before: EntityState = { ...state, accounts: new Map([[ALICE, aliceAcc], [BOB, prevBob]]) };
    const after: EntityState = { ...state, accounts: new Map([[ALICE, aliceAcc], [BOB, currBob]]) };
    expect(releasedSamePairs(before, after, new Map([[BOB, '']]))).toEqual(['1/2']);

    // Deferred (off-book) offer also wakes on withdrawal.
    const deferred = makeOffer(bobAcc, 'bid-def', 1, 2, QUOTE, BASE, PRICE);
    prevBob.state = { ...prevBob.state, swapOffers: prevBob.state.swapOffers.updated('bid-def', { ...deferred }) };
    currBob.state = { ...currBob.state, swapOffers: currBob.state.swapOffers.updated('bid-def', { ...deferred }) };
    expect(releasedDeferredSameOffers(before, after, new Map([[BOB, '']])).map(o => o.offerId)).toEqual(['bid-def']);
  });

  test('P2-1: priceTicks <= 0n returns typed invalid-order reject and fillPct uses exact BigInt', () => {
    const { aliceAcc } = setupHub();
    const badPriceOffer = makeOffer(aliceAcc, 'bad-price', 2, 1, BASE, QUOTE, 0n);
    const mat = deriveSameOrderbookMaterialization(markWorkingOrderbookOffer({ ...badPriceOffer, accountId: ALICE }), 0n, new Set([1, 2]));
    expect(mat.kind).toBe('reject');
    if (mat.kind === 'reject') expect(mat.reason).toBe('invalid-order:1000000:0');

    const negPriceOffer = makeOffer(aliceAcc, 'neg-price', 2, 1, BASE, QUOTE, -5n);
    const matNeg = deriveSameOrderbookMaterialization(markWorkingOrderbookOffer({ ...negPriceOffer, accountId: ALICE }), 0n, new Set([1, 2]));
    expect(matNeg.kind).toBe('reject');
    if (matNeg.kind === 'reject') expect(matNeg.reason).toBe('invalid-order:1000000:-5');

    // Huge BigInt precision test for fillPct (above Number.MAX_SAFE_INTEGER).
    const bigBase = 2n * 10n ** 24n;
    const bigLots = bigBase / getSwapLotScaleForDecimals(18);
    const bigQuote = (bigLots * PRICE) / 10_000n;
    const bigOffer = makeOffer(aliceAcc, 'big', 2, 1, bigBase, bigQuote, PRICE);
    const book = createBook({ bucketWidthTicks: 1n, maxOrders: 10, stpPolicy: 1 });
    const plan = buildSameFillResolvePlan({
      accountId: ALICE,
      offerId: bigOffer.offerId,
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
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 1,
      baseFee: 0n,
      swapTakerFeeBps: 10_000,
      rebalanceLiquidityFeeBps: 1n,
      rebalanceGasFee: 0n,
      rebalanceTimeoutMs: 60_000,
    };
    const ask = makeOffer(aliceAcc, 'ask', 2, 1, BASE, QUOTE, PRICE);
    const takerFee = (BASE * 9_999n) / 10_000n;
    const bid = { ...makeOffer(bobAcc, 'bid', 1, 2, QUOTE, BASE, PRICE), maxFee: takerFee, minNetReceive: BASE - takerFee };
    storeOffer(aliceAcc, ask);
    storeOffer(bobAcc, bid);
    seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, ask);
    // Clamped 9999 bps succeeds instead of throwing SwapNetAuthorizationError on 10000 bps.
    const res = processOrderbookSwaps(state, [markWorkingOrderbookOffer({ ...bid, accountId: BOB })], { tokenRegistry: TOKEN_REGISTRY });
    expect(res.accountTxs.filter(t => t.tx.type === 'swap_resolve' && t.tx.data.giveAmount > 0n)).toHaveLength(2);
  });

  test('P2-4: processOrderbookCancels and classifySameBookMaker handle disputed Accounts at 0 headroom without queueing swap_resolve', () => {
    const { state, ext, aliceAcc } = setupHub();
    const ask = makeOffer(aliceAcc, 'ask-disp', 2, 1, BASE, QUOTE, PRICE);
    storeOffer(aliceAcc, ask);
    const book = seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, ask);
    aliceAcc.status = 'disputed';
    // Fill mempool so remaining headroom is 0.
    aliceAcc.mempool = Array.from({ length: 100 }, () => ({
      type: 'direct_payment' as const,
      data: { fromEntityId: ALICE, toEntityId: HUB, tokenId: 1, amount: 1n, deliveryMode: 'direct' as const },
    }));
    const pass = makePass(state, ext);
    expect(classifySameBookMaker(pass, '1/2', getBookOrder(book, swapKey(ALICE, ask.offerId))!)).toBe('cancel');

    const cancelled = processOrderbookCancels(state, [{ accountId: ALICE, offerId: ask.offerId }]);
    expect(cancelled.accountTxs).toEqual([]);
    expect(cancelled.bookUpdates).toHaveLength(1);
    expect(cancelled.bookUpdates[0]!.book.orders.size).toBe(0);
  });

  test('P2-5 & P3-1: updateBookOrderForProgress survives BookPageSequenceExhaustedError and applyCommittedSwapCancelsToOrderbook uses swapKey', () => {
    const { state, ext, aliceAcc } = setupHub();
    const srcJuris = makeJurisdiction('src', 31_337, 'dd', 'ee');
    const dstJuris = makeJurisdiction('dst', 31_338, 'df', 'ef');
    const srcJ = jref(srcJuris);
    const dstJ = jref(dstJuris);
    const routeBase = buildPreparedCrossJurisdictionRoute({
      orderId: 'cj-exhausted',
      sourceSignerId: addr('a1'),
      targetSignerId: addr('b1'),
      sourceHubSignerId: addr('44'),
      targetHubSignerId: addr('44'),
      source: { jurisdiction: srcJ, entityId: ALICE, counterpartyEntityId: HUB, tokenId: 1, amount: 1_000_000_000n },
      target: { jurisdiction: dstJ, entityId: HUB, counterpartyEntityId: BOB, tokenId: 1, amount: 1_000_000_000n },
      status: 'intent',
      createdAt: 100_000,
      updatedAt: 100_000,
    }, { runtimeSeed: 'seed-5d', now: 100_000 });
    const route: CrossJurisdictionSwapRoute = { ...routeBase, status: 'partially_filled', fillRatio: 100 };
    const market = buildCrossJurisdictionMarketOffer(
      normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId),
      state.entityId,
    )!;
    const cjPairId = market.pairId;
    const cjPrice = market.priceTicks;
    const slots = Array.from({ length: BOOK_PRICE_PAGE_CAPACITY }, (_, i) => ({
      orderId: swapKey(ALICE, `fill-${i}`),
      ownerId: ALICE,
      qtyLots: 1n,
      seq: i + 1,
    }));
    const pages = createBookPricePageTree().updated(
      { priceTicks: cjPrice, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE },
      {
        headSlot: 0,
        nextSlot: BOOK_PRICE_PAGE_CAPACITY,
        liveCount: BOOK_PRICE_PAGE_CAPACITY,
        totalQtyLots: BigInt(BOOK_PRICE_PAGE_CAPACITY),
        slots,
      },
    );
    const orders = buildPersistentBookOrderMap(
      slots.map(slot => [slot.orderId, { orderId: slot.orderId, ownerId: ALICE, side: market.side, priceTicks: cjPrice, qtyLots: 1n, seq: slot.seq }]),
    );
    const fullBook: BookState = {
      params: { bucketWidthTicks: 1n, maxOrders: 100, stpPolicy: 1 },
      orders,
      bidPages: market.side === 0 ? pages : createBookPricePageTree(),
      askPages: market.side === 1 ? pages : createBookPricePageTree(),
      nextSeq: 17,
      tradeCount: 0,
      tradeQtySum: 0n,
      lastTradePriceTicks: 0n,
      lastAcceptedUsdAskPriceTicks: 0n,
      eventHash: 0n,
    };
    replaceOrderbookPair(ext, cjPairId, fullBook);
    state.crossJurisdictionSwaps = PersistentEntityCollectionMap.empty();
    const rootBefore = ext.books.get(cjPairId)!.askPages.rootHash();
    expect(() => updateBookOrderForProgress(state, route, [])).not.toThrow();
    expect(route.status).toBe('clear_requested');
    expect(ext.books.get(cjPairId)!.askPages.rootHash()).toBe(rootBefore);
    expect(getBookOrder(ext.books.get(cjPairId)!, `${ALICE}:${route.orderId}`)).toBeNull();

    // Source Hub as book owner: partial fill into an exhausted book transitions route to clear_requested
    // and emits requestCrossJurisdictionClear with cancelRemainder: true.
    const sourceHubRoute: CrossJurisdictionSwapRoute = { ...routeBase, orderId: 'cj-exhausted-src', status: 'resting', fillSeq: 0, fillRatio: 0 };
    state.crossJurisdictionSwaps = new EntityCollectionCandidateMap(
      PersistentEntityCollectionMap.from(new Map([[sourceHubRoute.orderId, sourceHubRoute]])),
      cloneCrossJurisdictionRoute,
    );
    const srcOutputs: EntityOutput[] = [];
    applyCrossJurisdictionOrderbookFills(
      state,
      [{
        accountId: ALICE,
        offerId: sourceHubRoute.orderId,
        orderId: swapKey(ALICE, sourceHubRoute.orderId),
        route: sourceHubRoute,
        fillSeq: 1,
        cancelRemainder: false,
        executionSourceAmount: 10_000_000n,
        executionTargetAmount: 10_000_000n,
      }],
      srcOutputs,
      [],
    );
    expect(state.crossJurisdictionSwaps.get(sourceHubRoute.orderId)?.status).toBe('clear_requested');
    expect(srcOutputs).toHaveLength(1);
    expect(srcOutputs[0]!.entityId.toLowerCase()).toBe(HUB.toLowerCase());
    expect(srcOutputs[0]!.entityTxs).toEqual([
      { type: 'requestCrossJurisdictionClear', data: { orderId: sourceHubRoute.orderId, cancelRemainder: true } },
    ]);

    // Remote Hub as book owner: HUB owns target leg on lower stack (srcJ), OTHER_HUB owns source leg on dstJ.
    // Partial fill into an exhausted book transitions route to clear_requested
    // and emits crossJurisdictionFillNotice to source Hub with cancelRemainder: true.
    const OTHER_HUB = entity('55');
    const remoteRouteBase = buildPreparedCrossJurisdictionRoute({
      orderId: 'cj-exhausted-remote',
      sourceSignerId: addr('a1'),
      targetSignerId: addr('b1'),
      sourceHubSignerId: addr('66'),
      targetHubSignerId: addr('44'),
      source: { jurisdiction: dstJ, entityId: ALICE, counterpartyEntityId: OTHER_HUB, tokenId: 1, amount: 1_000_000_000n },
      target: { jurisdiction: srcJ, entityId: HUB, counterpartyEntityId: BOB, tokenId: 1, amount: 1_000_000_000n },
      status: 'intent',
      createdAt: 100_000,
      updatedAt: 100_000,
    }, { runtimeSeed: 'seed-5d-remote', now: 100_000 });
    const remoteRoute: CrossJurisdictionSwapRoute = { ...remoteRouteBase, status: 'resting', fillSeq: 0, fillRatio: 0 };
    const remoteMarket = buildCrossJurisdictionMarketOffer(
      normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(remoteRoute), remoteRoute.source.entityId),
      state.entityId,
    )!;
    const remotePages = createBookPricePageTree().updated(
      { priceTicks: remoteMarket.priceTicks, pageSequence: MAX_BOOK_PRICE_PAGE_SEQUENCE },
      {
        headSlot: 0,
        nextSlot: BOOK_PRICE_PAGE_CAPACITY,
        liveCount: BOOK_PRICE_PAGE_CAPACITY,
        totalQtyLots: BigInt(BOOK_PRICE_PAGE_CAPACITY),
        slots: slots.map((slot, i) => ({ ...slot, orderId: swapKey(BOB, `rfill-${i}`), ownerId: BOB })),
      },
    );
    const remoteOrders = buildPersistentBookOrderMap(
      slots.map((slot, i) => {
        const oid = swapKey(BOB, `rfill-${i}`);
        return [oid, { orderId: oid, ownerId: BOB, side: remoteMarket.side, priceTicks: remoteMarket.priceTicks, qtyLots: 1n, seq: slot.seq }];
      }),
    );
    const remoteExt = makeExt();
    const remoteState: EntityState = { ...state, orderbookExt: remoteExt };
    replaceOrderbookPair(remoteExt, remoteMarket.pairId, {
      ...fullBook,
      orders: remoteOrders,
      bidPages: remoteMarket.side === 0 ? remotePages : createBookPricePageTree(),
      askPages: remoteMarket.side === 1 ? remotePages : createBookPricePageTree(),
    });
    remoteState.crossJurisdictionSwaps = new EntityCollectionCandidateMap(
      PersistentEntityCollectionMap.from(new Map([[remoteRoute.orderId, remoteRoute]])),
      cloneCrossJurisdictionRoute,
    );
    const remoteOutputs: EntityOutput[] = [];
    applyCrossJurisdictionOrderbookFills(
      remoteState,
      [{
        accountId: BOB,
        offerId: remoteRoute.orderId,
        orderId: swapKey(BOB, remoteRoute.orderId),
        route: remoteRoute,
        fillSeq: 1,
        cancelRemainder: false,
        executionSourceAmount: 10_000_000n,
        executionTargetAmount: 10_000_000n,
      }],
      remoteOutputs,
      [],
    );
    expect(remoteState.crossJurisdictionSwaps.get(remoteRoute.orderId)?.status).toBe('clear_requested');
    expect(remoteOutputs).toHaveLength(1);
    expect(remoteOutputs[0]!.entityId.toLowerCase()).toBe(OTHER_HUB.toLowerCase());
    expect(remoteOutputs[0]!.entityTxs[0]).toMatchObject({
      type: 'crossJurisdictionFillNotice',
      data: {
        orderId: remoteRoute.orderId,
        fillSeq: 1,
        cancelRemainder: true,
      },
    });

    // P3-1: applyCommittedSwapCancelsToOrderbook canonicalizes mixed-case accountId via swapKey.
    const ask = makeOffer(aliceAcc, 'ask-case', 2, 1, BASE, QUOTE, PRICE);
    seedBookWithOrder(ext, '1/2', aliceAcc, ALICE, ask);
    const mixedAlice = `0x${ALICE.slice(2).toUpperCase()}`;
    const touched = applyCommittedSwapCancelsToOrderbook(state, [{ accountId: mixedAlice, offerId: ask.offerId }]);
    expect(touched).toEqual(['1/2']);
    expect(getBookOrder(ext.books.get('1/2')!, swapKey(ALICE, ask.offerId))).toBeNull();
  });
});
