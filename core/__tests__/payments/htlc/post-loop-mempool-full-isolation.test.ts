import { expect, test } from 'bun:test';
import { LIMITS } from '../../../config/constants';
import { createDefaultDelta } from '../../../account/state/delta';
import { accountMempoolHeadroom, accountRoomReader } from '../../../account/input/mempool';
import {
  applyCommand,
  commitBookOverlay,
  createOrderbookExtState,
  forkBookState,
  getBookOrder,
  getStaticSwapTokenDimensions,
  replaceOrderbookPair,
} from '../../../books/swap';
import { markWorkingOrderbookOffer, normalizeSwapOfferForOrderbook } from '../../../books/swap/swap-execution';
import { processOrderbookSwaps } from '../../../entity/tx/handlers/account/orderbook';
import { processOrderbookCancels } from '../../../entity/tx/handlers/account/orderbook/cancels';
import { releasedDeferredSameOffers, releasedSamePairs } from '../../../entity/tx/handlers/account/orderbook/same/ack-resume';
import { hasAccountWorkNow, hasProposableAccount } from '../../../entity/consensus/account/work-index';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { createEmptyEnv } from '../../../runtime';
import { EntityAccountCandidateMap } from '../../../entity/state/candidate-map';
import { PersistentEntityAccountMap, getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import {
  addr,
  entity,
  installJurisdictions,
  makeAccount,
  makeJurisdiction,
  makeState,
  putTestAccountDelta,
  putTestAccountSwapOffer,
} from '../../helpers/cross-j';
import { catalogTokenRegistry, catalogUsdReferenceTokens } from '../../helpers/j-replica';
import { refusedAccountFrames } from '../../../entity/account/inbound-pre-reject';
import type { EntityState } from '../../../entity/types';
import type { AccountInput, AccountReplica, AccountTx } from '../../../types/account';

const hub = entity('11');
const maker = entity('22');
const taker = entity('33');
const base = 10n ** 18n;
const quote = 2500_000000n;
const fillerTx: AccountTx = { type: 'add_delta', data: { tokenId: 1 } };

const makeOrder = (
  offerId: string,
  accountId: string,
  side: 'ask' | 'bid',
  createdHeight: number,
) => {
  const giveTokenId = side === 'ask' ? 2 : 1;
  const wantTokenId = side === 'ask' ? 1 : 2;
  const giveAmount = side === 'ask' ? base : quote;
  const wantAmount = side === 'ask' ? quote : base;
  return normalizeSwapOfferForOrderbook(
    {
      offerId,
      fromEntity: hub,
      toEntity: accountId,
      makerIsLeft: false,
      createdHeight,
      giveTokenId,
      wantTokenId,
      ...getStaticSwapTokenDimensions(giveTokenId, wantTokenId),
      giveAmount,
      wantAmount,
      minNetReceive: wantAmount,
      maxFee: 0n,
      timeInForce: 0,
    },
    accountId,
  );
};

const setupHub = () => {
  const jurisdiction = makeJurisdiction('Testnet', 31337, 'dd', 'ee');
  const env = createEmptyEnv('r5-post-loop-mempool-full');
  installJurisdictions(env, jurisdiction);
  const hubState = makeState(hub, addr('11'), jurisdiction);
  const ext = createOrderbookExtState({
    entityId: hub,
    name: 'Hub',
    minTradeSize: 0n,
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: hub,
    spreadDistribution: { makerBps: 0, takerBps: 10000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  });
  hubState.orderbookExt = ext;
  hubState.accounts = PersistentEntityAccountMap.empty(hub, computeEntityAccountValueHash);
  const accounts = new EntityAccountCandidateMap(hubState.accounts);
  for (const id of [maker, taker]) {
    const account = makeAccount(hub, id, { chainId: 31337, depositoryAddress: addr('dd') });
    for (const tokenId of [1, 2]) {
      putTestAccountDelta(account, {
        ...createDefaultDelta(tokenId),
        leftCreditLimit: 10n ** 30n,
        rightCreditLimit: 10n ** 30n,
      });
    }
    accounts.set(id, account);
  }
  hubState.accounts = accounts.sealCandidate();
  return { env, hubState, ext };
};

const seedOffer = (account: AccountReplica, offer: ReturnType<typeof makeOrder>) => {
  putTestAccountSwapOffer(account, {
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

const matchOpts = {
  tokenRegistry: catalogTokenRegistry.map(token => ({ ...token, tokenType: 1 })),
  usdReferenceTokens: catalogUsdReferenceTokens,
};

test('R5 orderbook match never emits swap_resolve for a maker whose mempool is full (0 headroom)', () => {
  const { hubState, ext } = setupHub();
  const makerAsk = makeOrder('maker-ask-1', maker, 'ask', 1);
  const takerBid = makeOrder('taker-bid-1', taker, 'bid', 2);
  const writable = new EntityAccountCandidateMap(hubState.accounts);
  const makerAcc = getEntityAccountForWrite(writable, maker)!;
  const takerAcc = getEntityAccountForWrite(writable, taker)!;
  seedOffer(makerAcc, makerAsk);
  seedOffer(takerAcc, takerBid);
  // Seed maker offer on the book with space first.
  hubState.accounts = writable.sealCandidate();
  const seeded = processOrderbookSwaps(hubState, [markWorkingOrderbookOffer(makerAsk)], matchOpts);
  expect(seeded.accountTxs).toHaveLength(0);
  for (const { pairId, book } of seeded.bookUpdates) replaceOrderbookPair(ext, pairId, book);
  const pairId = seeded.bookUpdates[0]!.pairId;

  // Fill maker mempool to LIMITS.ACCOUNT_MEMPOOL_SIZE.
  const full = new EntityAccountCandidateMap(hubState.accounts);
  const fullMaker = getEntityAccountForWrite(full, maker)!;
  fullMaker.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => fillerTx);
  expect(accountMempoolHeadroom(fullMaker)).toBe(0);
  hubState.accounts = full.sealCandidate();

  // Taker crosses the book: MUST NOT emit swap_resolve for maker or remove maker's resting order!
  const matched = processOrderbookSwaps(hubState, [markWorkingOrderbookOffer(takerBid)], matchOpts);
  expect(matched.accountTxs.filter(row => row.accountId === maker)).toHaveLength(0);
  for (const { pairId: p, book } of matched.bookUpdates) replaceOrderbookPair(ext, p, book);
  expect(getBookOrder(ext.books.get(pairId)!, `${maker}:${makerAsk.offerId}`)).not.toBeNull();

  // Verify ack-resume wakes the suspended pair when headroom moves 0 -> 1.
  const afterState = { ...hubState };
  const afterAccounts = new EntityAccountCandidateMap(afterState.accounts);
  getEntityAccountForWrite(afterAccounts, maker)!.mempool.pop();
  afterState.accounts = afterAccounts.sealCandidate();
  const resumedPairs = releasedSamePairs(hubState, afterState, new Map([[maker, 'ack-hash']]));
  expect(resumedPairs).toContain(pairId);
  expect(releasedSamePairs(hubState, afterState, new Map([[maker, 'ack-hash']]), [], id => id === maker ? [fillerTx] : [])).not.toContain(pairId);
});

test('R6 single 2-ETH taker bid against two 1-ETH maker asks at maker headroom=1 fills exactly one order (CommandPendingResolves)', () => {
  const { hubState, ext } = setupHub();
  const makerAsk1 = makeOrder('maker-ask-1', maker, 'ask', 1);
  const makerAsk2 = makeOrder('maker-ask-2', maker, 'ask', 2);
  const takerBid2 = normalizeSwapOfferForOrderbook(
    {
      offerId: 'taker-bid-2x',
      fromEntity: hub,
      toEntity: taker,
      makerIsLeft: false,
      createdHeight: 3,
      giveTokenId: 1,
      wantTokenId: 2,
      ...getStaticSwapTokenDimensions(1, 2),
      giveAmount: quote * 2n,
      wantAmount: base * 2n,
      minNetReceive: base * 2n,
      maxFee: 0n,
      timeInForce: 0,
    },
    taker,
  );
  const writable = new EntityAccountCandidateMap(hubState.accounts);
  seedOffer(getEntityAccountForWrite(writable, maker)!, makerAsk1);
  seedOffer(getEntityAccountForWrite(writable, maker)!, makerAsk2);
  seedOffer(getEntityAccountForWrite(writable, taker)!, takerBid2);
  hubState.accounts = writable.sealCandidate();

  const seeded = processOrderbookSwaps(
    hubState,
    [markWorkingOrderbookOffer(makerAsk1), markWorkingOrderbookOffer(makerAsk2)],
    matchOpts,
  );
  for (const { pairId, book } of seeded.bookUpdates) replaceOrderbookPair(ext, pairId, book);
  const pairId = seeded.bookUpdates[0]!.pairId;

  const almostFull = new EntityAccountCandidateMap(hubState.accounts);
  const almostFullMaker = getEntityAccountForWrite(almostFull, maker)!;
  almostFullMaker.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, () => fillerTx);
  expect(accountMempoolHeadroom(almostFullMaker)).toBe(1);
  hubState.accounts = almostFull.sealCandidate();

  const matched = processOrderbookSwaps(hubState, [markWorkingOrderbookOffer(takerBid2)], matchOpts);
  expect(matched.accountTxs.filter(row => row.accountId === maker)).toHaveLength(1);
  for (const { pairId: p, book } of matched.bookUpdates) replaceOrderbookPair(ext, p, book);
  const remainingAsk1 = getBookOrder(ext.books.get(pairId)!, `${maker}:${makerAsk1.offerId}`);
  const remainingAsk2 = getBookOrder(ext.books.get(pairId)!, `${maker}:${makerAsk2.offerId}`);
  expect(remainingAsk1 === null || remainingAsk2 === null).toBe(true);
  expect(remainingAsk1 !== null || remainingAsk2 !== null).toBe(true);
});

test('R6 taker headroom=1 with own out-of-band resting order never emits a 2nd swap_resolve after sweep', () => {
  const runSweepCase = (freeSlots: 1 | 2) => {
    const { hubState, ext } = setupHub();
    const makerAsk = normalizeSwapOfferForOrderbook(
      {
        offerId: 'maker-ask-ref',
        fromEntity: hub,
        toEntity: maker,
        makerIsLeft: false,
        createdHeight: 1,
        giveTokenId: 2,
        wantTokenId: 1,
        ...getStaticSwapTokenDimensions(2, 1),
        giveAmount: base,
        wantAmount: 2600_000000n,
        minNetReceive: 2600_000000n,
        maxFee: 0n,
        timeInForce: 0,
      },
      maker,
    );
    const makerBid = normalizeSwapOfferForOrderbook(
      {
        offerId: 'maker-bid-ref',
        fromEntity: hub,
        toEntity: maker,
        makerIsLeft: false,
        createdHeight: 2,
        giveTokenId: 1,
        wantTokenId: 2,
        ...getStaticSwapTokenDimensions(1, 2),
        giveAmount: 2400_000000n,
        wantAmount: base,
        minNetReceive: base,
        maxFee: 0n,
        timeInForce: 0,
      },
      maker,
    );
    const staleBid = normalizeSwapOfferForOrderbook(
      {
        offerId: 'taker-stale-bid',
        fromEntity: hub,
        toEntity: taker,
        makerIsLeft: false,
        createdHeight: 3,
        giveTokenId: 1,
        wantTokenId: 2,
        ...getStaticSwapTokenDimensions(1, 2),
        giveAmount: 240_000000n,
        wantAmount: base,
        minNetReceive: base,
        maxFee: 0n,
        timeInForce: 0,
      },
      taker,
    );
    // Priced at 2600 so it genuinely crosses makerAsk (inside +-30% band around anchor=2500).
    const newBid = normalizeSwapOfferForOrderbook(
      {
        offerId: 'taker-new-bid',
        fromEntity: hub,
        toEntity: taker,
        makerIsLeft: false,
        createdHeight: 4,
        giveTokenId: 1,
        wantTokenId: 2,
        ...getStaticSwapTokenDimensions(1, 2),
        giveAmount: 2600_000000n,
        wantAmount: base,
        minNetReceive: base,
        maxFee: 0n,
        timeInForce: 0,
      },
      taker,
    );
    const writable = new EntityAccountCandidateMap(hubState.accounts);
    seedOffer(getEntityAccountForWrite(writable, maker)!, makerAsk);
    seedOffer(getEntityAccountForWrite(writable, maker)!, makerBid);
    seedOffer(getEntityAccountForWrite(writable, taker)!, staleBid);
    seedOffer(getEntityAccountForWrite(writable, taker)!, newBid);
    hubState.accounts = writable.sealCandidate();

    const seeded = processOrderbookSwaps(
      hubState,
      [markWorkingOrderbookOffer(makerAsk), markWorkingOrderbookOffer(makerBid)],
      matchOpts,
    );
    for (const { pairId, book } of seeded.bookUpdates) replaceOrderbookPair(ext, pairId, book);
    const pairId = seeded.bookUpdates[0]!.pairId;
    const refBidOrder = getBookOrder(ext.books.get(pairId)!, `${maker}:${makerBid.offerId}`)!;
    const staleOrderId = `${taker}:${staleBid.offerId}`;
    const withStale = commitBookOverlay(
      applyCommand(forkBookState(ext.books.get(pairId)!), {
        kind: 0,
        ownerId: taker,
        orderId: staleOrderId,
        side: refBidOrder.side,
        tif: 0,
        postOnly: false,
        priceTicks: refBidOrder.priceTicks / 10n,
        qtyLots: refBidOrder.qtyLots,
      }).state,
    );
    replaceOrderbookPair(ext, pairId, withStale);
    expect(getBookOrder(ext.books.get(pairId)!, staleOrderId)).not.toBeNull();

    const almostFull = new EntityAccountCandidateMap(hubState.accounts);
    getEntityAccountForWrite(almostFull, taker)!.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - freeSlots }, () => fillerTx);
    expect(accountMempoolHeadroom(almostFull.get(taker)!)).toBe(freeSlots);
    hubState.accounts = almostFull.sealCandidate();

    const matched = processOrderbookSwaps(hubState, [markWorkingOrderbookOffer(newBid)], matchOpts);
    for (const { pairId: p, book } of matched.bookUpdates) replaceOrderbookPair(ext, p, book);
    return {
      staleAfter: getBookOrder(ext.books.get(pairId)!, staleOrderId),
      newBidAfter: getBookOrder(ext.books.get(pairId)!, `${taker}:${newBid.offerId}`),
      takerTxs: matched.accountTxs.filter(row => row.accountId === taker),
      staleOfferId: staleBid.offerId,
      newOfferId: newBid.offerId,
    };
  };

  const atOne = runSweepCase(1);
  expect(atOne.staleAfter).toBeNull();
  expect(atOne.newBidAfter).toBeNull();
  expect(atOne.takerTxs).toHaveLength(1);
  expect(atOne.takerTxs[0]!.tx).toMatchObject({ type: 'swap_resolve', data: { offerId: atOne.staleOfferId } });

  // Positive control: with 2 free slots, staleBid is swept AND the crossing newBid fills.
  const atTwo = runSweepCase(2);
  expect(atTwo.staleAfter).toBeNull();
  expect(atTwo.takerTxs).toHaveLength(2);
  expect(atTwo.takerTxs.map(row => (row.tx as { data: { offerId: string } }).data.offerId).sort()).toEqual(
    [atTwo.newOfferId, atTwo.staleOfferId].sort(),
  );
});

test('R6 releasedDeferredSameOffers skips queued swap_cancel_request and stagedAccountTxs and wakes without 0->positive transition', () => {
  const { hubState, ext } = setupHub();
  const offer1 = makeOrder('deferred-1', maker, 'ask', 1);
  const offer2 = makeOrder('deferred-cancel-2', maker, 'ask', 2);
  const writable = new EntityAccountCandidateMap(hubState.accounts);
  const makerAcc = getEntityAccountForWrite(writable, maker)!;
  seedOffer(makerAcc, offer1);
  seedOffer(makerAcc, offer2);
  hubState.accounts = writable.sealCandidate();

  const released = releasedDeferredSameOffers(hubState, hubState, new Map([[maker, 'ack-hash']]));
  expect(released.map(o => o.offerId).sort()).toEqual(['deferred-1', 'deferred-cancel-2']);

  const filteredStaged = releasedDeferredSameOffers(
    hubState,
    hubState,
    new Map([[maker, 'ack-hash']]),
    id => id === maker ? [{ type: 'swap_cancel_request', data: { offerId: 'deferred-cancel-2' } }] : [],
  );
  expect(filteredStaged.map(o => o.offerId)).toEqual(['deferred-1']);

  const fullState = { ...hubState };
  const fullCand = new EntityAccountCandidateMap(fullState.accounts);
  getEntityAccountForWrite(fullCand, maker)!.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, () => fillerTx);
  fullState.accounts = fullCand.sealCandidate();
  expect(releasedDeferredSameOffers(
    hubState,
    fullState,
    new Map([[maker, 'ack-hash']]),
    id => id === maker ? [fillerTx] : [],
  )).toHaveLength(0);
  expect(ext.books.size).toBe(0);
});

test('R5 orderbook match with maker headroom=1 fills at most one resting order in a single taker command', () => {
  const { hubState, ext } = setupHub();
  const makerAsk1 = makeOrder('maker-ask-1', maker, 'ask', 1);
  const makerAsk2 = makeOrder('maker-ask-2', maker, 'ask', 2);
  const takerBid1 = makeOrder('taker-bid-1', taker, 'bid', 3);
  const takerBid2 = makeOrder('taker-bid-2', taker, 'bid', 4);
  const writable = new EntityAccountCandidateMap(hubState.accounts);
  seedOffer(getEntityAccountForWrite(writable, maker)!, makerAsk1);
  seedOffer(getEntityAccountForWrite(writable, maker)!, makerAsk2);
  seedOffer(getEntityAccountForWrite(writable, taker)!, takerBid1);
  seedOffer(getEntityAccountForWrite(writable, taker)!, takerBid2);
  hubState.accounts = writable.sealCandidate();

  const seeded = processOrderbookSwaps(
    hubState,
    [markWorkingOrderbookOffer(makerAsk1), markWorkingOrderbookOffer(makerAsk2)],
    matchOpts,
  );
  for (const { pairId, book } of seeded.bookUpdates) replaceOrderbookPair(ext, pairId, book);

  const almostFull = new EntityAccountCandidateMap(hubState.accounts);
  const almostFullMaker = getEntityAccountForWrite(almostFull, maker)!;
  almostFullMaker.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, () => fillerTx);
  expect(accountMempoolHeadroom(almostFullMaker)).toBe(1);
  hubState.accounts = almostFull.sealCandidate();

  const matched = processOrderbookSwaps(
    hubState,
    [markWorkingOrderbookOffer(takerBid1), markWorkingOrderbookOffer(takerBid2)],
    matchOpts,
  );
  expect(matched.accountTxs.filter(row => row.accountId === maker).length).toBeLessThanOrEqual(1);
});

test('R5 orderbook cancel with full mempool defers cleanly without removing resting book order', () => {
  const { hubState, ext } = setupHub();
  const makerAsk = makeOrder('maker-ask-cancel', maker, 'ask', 1);
  const writable = new EntityAccountCandidateMap(hubState.accounts);
  seedOffer(getEntityAccountForWrite(writable, maker)!, makerAsk);
  hubState.accounts = writable.sealCandidate();
  const seeded = processOrderbookSwaps(hubState, [markWorkingOrderbookOffer(makerAsk)], matchOpts);
  for (const { pairId, book } of seeded.bookUpdates) replaceOrderbookPair(ext, pairId, book);
  const pairId = seeded.bookUpdates[0]!.pairId;

  const full = new EntityAccountCandidateMap(hubState.accounts);
  getEntityAccountForWrite(full, maker)!.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => fillerTx);
  hubState.accounts = full.sealCandidate();

  const cancelled = processOrderbookCancels(hubState, [{ accountId: maker, offerId: makerAsk.offerId }]);
  expect(cancelled.accountTxs).toHaveLength(0);
  expect(cancelled.bookUpdates).toHaveLength(0);
  expect(getBookOrder(ext.books.get(pairId)!, `${maker}:${makerAsk.offerId}`)).not.toBeNull();
});

test('R5 hasAccountWorkNow subtracts stagedAccountTxs on upstream Account A (Neon P1-1b / Astra P1-2)', () => {
  const { env, hubState } = setupHub();
  const hashlock = `0x${'dd'.repeat(32)}`;
  const entries = new Map(hubState.paybook.entries);
  entries.set(hashlock, {
    hashlock,
    tokenId: 1,
    amount: 10n,
    inboundEntity: maker,
    outboundEntity: taker,
    pendingFee: 0n,
    createdTimestamp: hubState.timestamp,
  });
  hubState.paybook = { ...hubState.paybook, entries: PersistentEntityCollectionMap.from(entries, 'paybookHashlock') };

  const writable = new EntityAccountCandidateMap(hubState.accounts);
  getEntityAccountForWrite(writable, maker)!.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, () => fillerTx);
  getEntityAccountForWrite(writable, taker)!.mempool = [{
    type: 'htlc_lock',
    data: { lockId: hashlock, hashlock, tokenId: 1, amount: 10n, timelock: 1n, revealBeforeHeight: 1 },
  }];
  hubState.accounts = writable.sealCandidate();

  const outAcc = hubState.accounts.get(taker)!;
  expect(hasAccountWorkNow(env, hubState, outAcc, hubState.timestamp)).toBe(true);
  expect(hasAccountWorkNow(
    env,
    hubState,
    outAcc,
    hubState.timestamp,
    [],
    accountRoomReader(id => id === maker ? [fillerTx] : []),
  )).toBe(false);
});

/** One queue row that counts how often somebody reads it. */
const countedRow = (): { row: AccountTx; reads: () => number } => {
  let reads = 0;
  return { row: { get type() { reads += 1; return 'add_delta'; }, data: { tokenId: 1 } } as unknown as AccountTx, reads: () => reads };
};

// Counterexample: 10,000 Accounts each hold one lock that waits for the room of the same full payer.
test('a wake check counts the queue of a full payer once for all Accounts that wait for it', () => {
  const { env, hubState } = setupHub();
  const { row, reads } = countedRow();
  const payer = { ...hubState.accounts.get(maker)!, mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => row) };
  const waiting = Array.from({ length: 200 }, (_, index) => {
    const hashlock = `0x${index.toString(16).padStart(64, '0')}`;
    const lock = { type: 'htlc_lock', data: { lockId: hashlock, hashlock, tokenId: 1, amount: 1n, timelock: 1n, revealBeforeHeight: 1 } } as AccountTx;
    return { id: `waiting-${index}`, hashlock, account: { ...hubState.accounts.get(taker)!, mempool: [lock] } };
  });
  const accounts = new Map([[maker, payer], ...waiting.map(({ id, account }) => [id, account] as const)]);
  const state = {
    ...hubState,
    paybook: { ...hubState.paybook, entries: new Map(waiting.map(({ id, hashlock }) => [hashlock, {
      hashlock, tokenId: 1, amount: 1n, inboundEntity: maker, outboundEntity: id, pendingFee: 0n, createdTimestamp: 1,
    }])) },
    accounts: { get: (id: string) => accounts.get(id), workKeys: () => waiting.map(({ id }) => id) },
  } as unknown as EntityState;
  expect(hasProposableAccount(env, state)).toBe(false);
  expect(reads()).toBe(LIMITS.ACCOUNT_MEMPOOL_SIZE);
  payer.mempool.pop();
  expect(hasProposableAccount(env, state)).toBe(true);
});

test('many Trusted payments to one payee count its queue once', () => {
  const { hubState } = setupHub();
  const { row, reads } = countedRow();
  const payee = { ...hubState.accounts.get(taker)!, mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 2 }, () => row) };
  const payer = hubState.accounts.get(maker)!;
  const state = { ...hubState, accounts: { get: (id: string) => id === taker ? payee : id === maker ? payer : undefined } } as unknown as EntityState;
  const payment = { type: 'direct_payment', data: {
    tokenId: 1, amount: 1_000n, forwardAmount: 900n, route: [hubState.entityId, taker], fromEntityId: maker,
    toEntityId: hubState.entityId, deliveryMode: 'trusted',
  } } as unknown as AccountTx;
  const inputs = Array.from({ length: 100 }, () => ({
    kind: 'ack_frame', fromEntityId: maker, toEntityId: hubState.entityId,
    proposal: { frame: { height: payer.currentHeight + 1, timestamp: 1, accountTxs: [payment] } },
  }) as unknown as AccountInput);
  const refused = refusedAccountFrames(state, inputs);
  expect(inputs.map(input => refused.get(input))).toEqual(inputs.map((_, index) => index < 2 ? undefined : 'TRUSTED_PAYEE_QUEUE_FULL'));
  expect(reads()).toBeLessThanOrEqual(4 * LIMITS.ACCOUNT_MEMPOOL_SIZE);
});
