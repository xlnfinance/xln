import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { applyAccountInput, proposeAccountFrame } from '../../account/consensus';
import { isProposedAccountFrame } from '../../account/consensus/result';
import { applyAccountDisputeStarted } from '../../account/settlement/j-finality';
import { createAccountConsensusContext } from '../../entity/account/account-consensus-context';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../account/crypto';
import { generateLazyEntityId } from '../../entity/factory';
import { signEntityHashes } from '../../hanko/signing';
import { createEmptyEnv } from '../../runtime';
import {
  installJurisdictions,
  makeAccount,
  makeJurisdiction,
  makeState,
  putTestAccountDelta,
  putTestAccountSwapOffer,
  openWritableEntityAccounts,
  getTestAccountForWrite,
} from '../helpers/cross-j';
import { catalogTokenRegistry } from '../helpers/j-replica';
import { createDefaultDelta } from '../../account/state/delta';
import { buildIndependentMakerTakerPlan } from '../../scripts/operations/hlt/workload/worker-same-plan';
import {
  createOrderbookExtState,
  DEFAULT_SPREAD_DISTRIBUTION,
  getBestAsk,
  getBestBid,
  replaceOrderbookPair,
  rebuildOrderbookPairIndex,
} from '../../books/swap';
import {
  markWorkingOrderbookOffer,
  normalizeSwapOfferForOrderbook,
  buildSwapResolveDataFromOrderbookFill,
} from '../../books/swap/swap-execution';
import { processOrderbookSwaps } from '../../entity/tx/handlers/account/orderbook';
import { hasPendingFrameTokenDebit } from '../../entity/tx/handlers/account/orderbook/same/pass';
import type { AccountReplica, SwapOffer, AccountInput } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import type { EntityState } from '../../entity/types';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../helpers/entity-frame';
import { accountInputAck } from '../../account/consensus/flush';
import { releasedSamePairs } from '../../entity/tx/handlers/account/orderbook/same/ack-resume';
import { createEntityFrameCandidateState } from '../../entity/state-clone';
import { prepareLocallyAuthoredEntityTxs } from '../../entity/command';
import { runAccountAuthorityEntityStage } from '../../entity/consensus/account/execution-stage';
import { TsAccountWorkerAuthority } from '../../runtime/workers/account';
import { swapResolveTx } from '../helpers/consensus/swap-resolve';

const price = 25_000_000n;
const setup = () => {
  const seed = 'xln-h1-ack-resume';
  const env = createEmptyEnv(seed);
  const j = makeJurisdiction('h1', 31337, 'dd', 'ee');
  installJurisdictions(env, j);
  const jurisdiction = env.state.jReplicas.get(j.name);
  assert(jurisdiction, 'Missing H1 jurisdiction');
  jurisdiction.tokenRegistry = catalogTokenRegistry.map(token => ({ ...token, tokenType: 1 }));
  env.quietRuntimeLogs = true;
  env.state.timestamp = 10000;
  const identity = (name: string) => {
    const signer = deriveSignerAddressSync(seed, name).toLowerCase();
    registerSignerKey(env, signer, deriveSignerKeySync(seed, name));
    return { signer, id: generateLazyEntityId([signer], 1n).toLowerCase() };
  };
  const hub = identity('hub'),
    maker = identity('maker'),
    taker = identity('taker');
  const certify = async (owner: typeof hub, input: AccountInput) => {
    const msg = structuredClone(input);
    const sign = async (hash: string) => {
      const [signature] = await signEntityHashes(env, owner.id, owner.signer, [hash]);
      assert(signature, `Missing Account signature from ${owner.id}`);
      return signature;
    };
    if (msg.kind === 'ack_frame') {
      msg.proposal.frameHanko = await sign(msg.proposal.frame.stateHash);
      if (msg.proposal.disputeHanko) msg.proposal.disputeHanko.hanko = await sign(msg.proposal.disputeHanko.hash);
    }
    const ack = accountInputAck(msg);
    if (ack) {
      ack.frameHanko = await sign(ack.frameHash);
      if (ack.disputeHanko) ack.disputeHanko.hanko = await sign(ack.disputeHanko.hash);
    }
    return msg;
  };
  return { env, hub, j, maker, taker, certify };
};

const install = (account: AccountReplica, id: string, tx: EntityTx) => {
  assert(tx.type === 'placeSwapOffer', `Expected a swap offer, received ${tx.type}`);
  const { counterpartyEntityId, ...terms } = tx.data;
  const offer: SwapOffer = {
    ...terms,
    makerIsLeft: account.state.leftEntity === id,
    createdHeight: 1,
    priceTicks: price,
    timeInForce: 0,
  };
  putTestAccountSwapOffer(account, offer);
  for (const tokenId of [1, 2]) {
    const delta = {
      ...(account.state.deltas.get(tokenId) ?? createDefaultDelta(tokenId)),
      leftCreditLimit: 10n ** 30n,
      rightCreditLimit: 10n ** 30n,
    };
    if (tokenId === offer.giveTokenId) delta[offer.makerIsLeft ? 'leftHold' : 'rightHold'] += offer.giveAmount;
    putTestAccountDelta(account, delta);
  }
  return offer;
};

const workingOffer = (id: string, account: AccountReplica, offer: SwapOffer) => {
  const { leftEntity: fromEntity, rightEntity: toEntity } = account.state;
  return markWorkingOrderbookOffer(normalizeSwapOfferForOrderbook({ ...offer, fromEntity, toEntity }, id));
};

/** `spareCredit` caps what the Hub can still send the maker once the pending fill commits. */
const crossed = async (spareCredit?: (ask: SwapOffer) => bigint) => {
  const { env, hub, j, maker, taker, certify } = setup();
  const plan = buildIndependentMakerTakerPlan(hub.id, 'prod-load-0', 20, 1, 10_000_000n, price, price);
  const priorAsk = plan.makerPlans[0]?.offers[18];
  const nextAsk = plan.makerPlans[0]?.offers[19];
  const nextBid = plan.takerPlans[0]?.offers[19];
  assert(priorAsk && nextAsk && nextBid, 'Expected asks 19 and 20 and bid 20 in the H1 plan');
  const a = makeAccount(hub.id, maker.id);
  const peer = makeAccount(maker.id, hub.id);
  const b = makeAccount(hub.id, taker.id);
  const prior = install(a, maker.id, priorAsk);
  const ask = install(a, maker.id, nextAsk);
  install(peer, maker.id, priorAsk);
  install(peer, maker.id, nextAsk);
  const bid = install(b, taker.id, nextBid);
  if (spareCredit) {
    for (const account of [a, peer]) {
      const delta = account.state.deltas.get(ask.wantTokenId);
      assert(delta, `Missing maker delta for token ${ask.wantTokenId}`);
      const hubCredit = ask.makerIsLeft ? 'rightCreditLimit' : 'leftCreditLimit';
      putTestAccountDelta(account, { ...delta, [hubCredit]: prior.wantAmount + spareCredit(ask) });
    }
  }
  const before = makeState(hub.id, hub.signer, j);
  const ext = createOrderbookExtState({
    entityId: hub.id,
    name: 'Hub',
    usdQuoteAuthorityEntityId: hub.id,
    minTradeSize: 0n,
    spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
    referenceTokenId: 2,
  });
  before.orderbookExt = ext;
  const accounts = openWritableEntityAccounts(before);
  accounts.set(maker.id, a);
  accounts.set(taker.id, b);
  const add = (id: string, account: AccountReplica, offer: SwapOffer) => {
    const working = workingOffer(id, account, offer);
    const result = processOrderbookSwaps(before, [working], { tokenRegistry: catalogTokenRegistry });
    expect(result.accountTxs).toHaveLength(0);
    for (const { pairId, book } of result.bookUpdates) replaceOrderbookPair(ext, pairId, book);
  };
  add(maker.id, a, ask);
  const oneSided = ext.books.get('1/2');
  assert(oneSided, 'Missing 1/2 book after the resting ask');
  a.mempool = [
    {
      type: 'swap_resolve',
      data: buildSwapResolveDataFromOrderbookFill(prior, prior.giveAmount, prior.wantAmount, false),
    },
  ];
  const context = () => createAccountConsensusContext(env);
  const proposal = await proposeAccountFrame(context(), a, 10000, 0);
  assert(isProposedAccountFrame(proposal), 'Missing resolution proposal for ask 19');
  const pending = a.pendingFrame;
  assert(pending, 'Missing pending resolution for ask 19');
  expect(hasPendingFrameTokenDebit(a, ask.wantTokenId)).toBe(true);
  add(taker.id, b, bid);
  const book = ext.books.get('1/2');
  assert(book, 'Missing 1/2 book after bid 20');
  expect(getBestBid(book)).toBe(price);
  expect(getBestAsk(book)).toBe(price);
  expect(book.tradeCount).toBe(0);
  expect([...book.orders.values()].map(o => o.qtyLots)).toEqual([4000n, 4000n]);
  const recovered = rebuildOrderbookPairIndex({ ...ext });
  expect(ext.orderPairs).toEqual(recovered);
  expect(recovered.size).toBe(2);
  const received = await applyAccountInput(context(), peer, await certify(hub, proposal.accountInput));
  assert(received.ok && received.response?.kind === 'ack', 'Expected an ACK for ask 19');
  const ack = received.response;
  const input = async (credit?: { tokenId: number; amount: bigint }): Promise<EntityTx> => {
    let message: AccountInput = ack;
    if (credit) {
      peer.mempool = [{ type: 'set_credit_limit', data: credit }];
      const proposed = await proposeAccountFrame(context(), peer, 10000, 0);
      assert(isProposedAccountFrame(proposed), 'Missing successor proposal for a combined ACK');
      message = proposed.accountInput;
      expect(message.kind).toBe('ack_frame');
    }
    expect(accountInputAck(message)?.frameHash).toBe(pending.stateHash);
    return { type: 'accountInput', data: await certify(maker, message) };
  };
  return { env, before, book, hub, maker, taker, ask, bid, prior, input, oneSided };
};

const matchedBook = (state: EntityState) => {
  const ext = state.orderbookExt;
  assert(ext, 'Missing H1 orderbook after ACK');
  const updated = ext.books.get('1/2');
  assert(updated, 'Missing 1/2 book after ACK');
  return { ext, updated };
};

test('a signed partial fill ACK keeps the subminimum row and rejects a new ask of the same size', async () => {
  const { env, hub, j, maker, taker, certify } = setup();
  const plan = (label: string, quote: bigint) => buildIndependentMakerTakerPlan(hub.id, label, 1, 1, quote, price, price);
  const sell = plan('ask', 30_000_000n).makerPlans[0]?.offers[0];
  const buy = plan('bid', 20_000_000n).takerPlans[0]?.offers[0];
  const small = plan('small', 10_000_000n).makerPlans[0]?.offers[0];
  const nextBuy = plan('next', 20_000_000n).takerPlans[0]?.offers[0];
  assert(sell && buy && small && nextBuy);
  const seller = makeAccount(hub.id, maker.id);
  const peer = makeAccount(maker.id, hub.id);
  const buyer = makeAccount(hub.id, taker.id);
  const ask = install(seller, maker.id, sell);
  install(peer, maker.id, sell);
  const bid = install(buyer, taker.id, buy);
  const before = makeState(hub.id, hub.signer, j);
  const ext = createOrderbookExtState({
    entityId: hub.id,
    name: 'Hub',
    usdQuoteAuthorityEntityId: hub.id,
    minTradeSize: 20_000_000n,
    spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
    referenceTokenId: 2,
  });
  before.orderbookExt = ext;
  const accounts = openWritableEntityAccounts(before);
  accounts.set(maker.id, seller);
  accounts.set(taker.id, buyer);
  const options = { tokenRegistry: catalogTokenRegistry };
  const initial = processOrderbookSwaps(before, [
    workingOffer(maker.id, seller, ask),
    workingOffer(taker.id, buyer, bid),
  ], options);
  for (const { pairId, book } of initial.bookUpdates) replaceOrderbookPair(ext, pairId, book);
  const prior = matchedBook(before).updated;
  expect(prior.tradeCount).toBe(1);
  expect(prior.orders.size).toBe(1);
  seller.mempool = initial.accountTxs.filter(item => item.accountId === maker.id).map(item => item.tx);
  const context = () => createAccountConsensusContext(env);
  const proposal = await proposeAccountFrame(context(), seller, 10000, 0);
  assert(isProposedAccountFrame(proposal));
  const received = await applyAccountInput(context(), peer, await certify(hub, proposal.accountInput));
  assert(received.ok && received.response?.kind === 'ack');
  const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, before, [
    { type: 'accountInput', data: await certify(maker, received.response) },
  ]);
  const committed = newState.accounts.get(maker.id);
  assert(committed);
  expect(committed.currentHeight).toBe(1);
  expect(committed.state.swapOffers.get(ask.offerId)?.wantAmount).toBe(10_000_000n);
  expect(committed.pendingFrame).toBeUndefined();
  expect(committed.mempool).toEqual([]);
  const { updated } = matchedBook(newState);
  expect([...updated.orders]).toEqual([...prior.orders]);
  expect(updated.eventHash).toBe(prior.eventHash);

  const next = createEntityFrameCandidateState(newState);
  const makerAccount = getTestAccountForWrite(next, maker.id);
  const fresh = install(makerAccount, maker.id, small);
  const rejected = processOrderbookSwaps(next, [workingOffer(maker.id, makerAccount, fresh)], options);
  expect(rejected.accountTxs).toMatchObject([{
    accountId: maker.id,
    tx: { type: 'swap_resolve', data: {
      offerId: fresh.offerId, cancelRemainder: true, comment: 'below-minTradeSize:10000000',
    } },
  }]);
  const takerAccount = getTestAccountForWrite(next, taker.id);
  const incoming = install(takerAccount, taker.id, nextBuy);
  const filled = processOrderbookSwaps(next, [workingOffer(taker.id, takerAccount, incoming)], options);
  expect(filled.accountTxs.filter(item => item.accountId === maker.id)).toMatchObject([{
    tx: { type: 'swap_resolve', data: { offerId: ask.offerId, wantAmount: 10_000_000n } },
  }]);
  expect(filled.bookUpdates[0]?.book.tradeCount).toBe(2);
});

test.each(['ack', 'ack_frame', 'duplicate'])('signed %s releases the next crossed offer exactly once', async kind => {
  const { env, before, book, maker, taker, prior, ask, bid, input } = await crossed();
  const tx = await input(kind === 'ack_frame' ? { tokenId: 2, amount: 10n ** 29n } : undefined);
  const batch = kind === 'duplicate' ? [tx, tx] : [tx];
  const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, before, batch);
  const committed = newState.accounts.get(maker.id);
  assert(committed, 'Missing maker account after ACK');
  expect(committed.currentHeight).toBe(kind === 'ack_frame' ? 2 : 1);
  expect(committed.state.swapOffers.has(prior.offerId)).toBe(false);
  const { ext, updated } = matchedBook(newState);
  expect(updated.tradeCount).toBe(1);
  expect(updated.orders.size).toBe(0);
  expect(ext.orderPairs.size).toBe(0);
  expect(book.tradeCount).toBe(0);
  const resolves = [maker, taker].map(({ id }) => {
    const frame = newState.accounts.get(id)?.pendingFrame;
    assert(frame, `Missing pending resolution frame for ${id}`);
    return frame.accountTxs.filter(tx => tx.type === 'swap_resolve').map(tx => tx.data.offerId);
  });
  expect(resolves).toEqual([[ask.offerId], [bid.offerId]]);
});

test('signed ACK skips a disputed bid and the next incoming ask retires it without either fill', async () => {
  const { env, before, book, maker, taker, prior, ask, bid, input } = await crossed();
  const hash = before.accounts.get(maker.id)?.pendingFrame?.stateHash;
  assert(hash, 'Missing pending maker frame before ACK');
  const buyer = getTestAccountForWrite(before, taker.id);
  const { leftResponseSeconds, rightResponseSeconds } = buyer.state.disputeConfig;
  applyAccountDisputeStarted(buyer, {
    kind: 'dispute_started',
    starterEntityId: taker.id,
    initialProofbodyHash: '0x' + '44'.repeat(32),
    initialNonce: 1,
    initialProposerIsLeft: bid.makerIsLeft,
    disputeStartTimestamp: 9,
    disputeTimeout: 9 + leftResponseSeconds + rightResponseSeconds,
    leftResponseSeconds,
    rightResponseSeconds,
    jNonce: 1,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofbodyHash: '0x' + '00'.repeat(32),
    observedBlockNumber: 1,
  });

  const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, before, [await input()]);
  const seller = newState.accounts.get(maker.id);
  const frozen = newState.accounts.get(taker.id);
  assert(seller && frozen, 'Missing accounts after ACK');
  expect(seller.currentHeight).toBe(1);
  expect(seller.currentFrame.stateHash).toBe(hash);
  expect(seller.state.swapOffers.has(prior.offerId)).toBe(false);
  expect(seller.state.swapOffers.has(ask.offerId)).toBe(true);
  expect(frozen.status).toBe('disputed');
  expect(frozen.state.swapOffers.has(bid.offerId)).toBe(true);
  for (const account of [seller, frozen]) {
    expect(account.pendingFrame).toBeUndefined();
    expect(account.mempool).toEqual([]);
  }
  expect(releasedSamePairs(before, newState, new Map([[maker.id, hash]]))).toEqual(['1/2']);
  const { ext, updated } = matchedBook(newState);
  expect(updated.tradeCount).toBe(0);
  expect(updated.tradeQtySum).toBe(0n);
  expect(updated.eventHash).toBe(book.eventHash);
  expect([...updated.orders]).toEqual([...book.orders]);
  expect(new Map(ext.orderPairs)).toEqual(rebuildOrderbookPairIndex({ ...ext }));

  // Resume skips the frozen bid. A new ask encounters it as a resting maker and removes only its book row.
  const next = createEntityFrameCandidateState(newState);
  const account = getTestAccountForWrite(next, maker.id);
  const plan = buildIndependentMakerTakerPlan(next.entityId, 'after-dispute', 1, 1, 10_000_000n, price, price);
  const tx = plan.makerPlans[0]?.offers[0];
  assert(tx, 'Missing incoming ask');
  const incoming = install(account, maker.id, tx);
  const { leftEntity: fromEntity, rightEntity: toEntity } = account.state;
  const offer = normalizeSwapOfferForOrderbook({ ...incoming, fromEntity, toEntity }, maker.id);
  const result = processOrderbookSwaps(next, [markWorkingOrderbookOffer(offer)], { tokenRegistry: catalogTokenRegistry });
  expect(result.accountTxs).toEqual([]);
  const after = result.bookUpdates.find(row => row.pairId === '1/2')?.book;
  assert(after, 'Missing 1/2 book after incoming ask');
  expect(after.tradeCount).toBe(0);
  expect(getBestBid(after)).toBeNull();
  expect(getBestAsk(after)).toBe(price);
  expect([...after.orders.values()].map(row => row.ownerId)).toEqual([maker.id, maker.id]);
  expect(next.accounts.get(taker.id)?.state.swapOffers.has(bid.offerId)).toBe(true);
});

test('resumed matching respects capacity consumed by the acknowledged fill', async () => {
  const { env, before, maker, taker, ask, input } = await crossed(() => 0n);
  const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, before, [await input()]);
  const { ext, updated } = matchedBook(newState);
  expect(updated.tradeCount).toBe(0);
  expect(updated.orders.size).toBe(1);
  expect([...ext.orderPairs]).toEqual([...rebuildOrderbookPairIndex({ ...ext })]);
  const buyer = newState.accounts.get(taker.id);
  const cancellation = newState.accounts.get(maker.id)?.pendingFrame;
  assert(buyer, 'Missing taker account after capacity rejection');
  assert(cancellation, 'Missing maker cancellation after capacity rejection');
  expect(buyer.pendingFrame).toBeUndefined();
  expect(cancellation.accountTxs).toMatchObject([
    { type: 'swap_resolve', data: { offerId: ask.offerId, giveAmount: 0n, cancelRemainder: true } },
  ]);
});

// A resolve always lands behind debits the Hub queued earlier in the same Account mempool. Sizing the
// match from committed capacity alone makes the Hub's own proposal reject the resolve, and a rejected
// swap_resolve halts the Runtime.
test('a fill never overspends the capacity a queued payment to the maker already takes', async () => {
  const payment = 1_000_000n;
  const { env, before, hub, maker, ask, input } = await crossed(offer => offer.wantAmount);
  const account = getTestAccountForWrite(before, maker.id);
  const queued = await applyAccountInput(createAccountConsensusContext(env), account, {
    kind: 'enqueue',
    txs: [{
      type: 'direct_payment',
      data: {
        tokenId: ask.wantTokenId,
        amount: payment,
        route: [maker.id],
        fromEntityId: hub.id,
        toEntityId: maker.id,
        deliveryMode: 'direct',
      },
    }],
  });
  expect(queued.ok).toBe(true);
  const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, before, [await input()]);
  expect(matchedBook(newState).updated.tradeCount).toBe(0);
  const frame = newState.accounts.get(maker.id)?.pendingFrame;
  assert(frame, 'Missing maker frame after the payment and the resolve');
  expect(frame.accountTxs).toMatchObject([
    { type: 'direct_payment', data: { amount: payment } },
    { type: 'swap_resolve', data: { offerId: ask.offerId, cancelRemainder: true } },
  ]);
});

test('a maker that revokes credit under a queued fill delays its own settlement, never halts the Hub', async () => {
  const { env, before, maker, ask, input } = await crossed();
  const account = getTestAccountForWrite(before, maker.id);
  const fill = {
    type: 'swap_resolve' as const,
    data: buildSwapResolveDataFromOrderbookFill(ask, ask.giveAmount, ask.wantAmount, false),
  };
  expect((await applyAccountInput(createAccountConsensusContext(env), account, { kind: 'enqueue', txs: [fill] })).ok).toBe(true);
  const revoke = await input({ tokenId: ask.wantTokenId, amount: 0n });
  const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, before, [revoke]);
  expect(newState.accounts.get(maker.id)?.mempool).toEqual([fill]);
});

// Any enumeration of accounts, books or resting rows should fail this test.
const indexedOnly = <T extends object>(map: T): T =>
  new Proxy(map, {
    get(target, property) {
      assert(property === 'get' || property === 'has', `Unexpected full scan via ${String(property)}`);
      const read: unknown = Reflect.get(target, property);
      assert(typeof read === 'function', `Missing index method ${property}`);
      return read.bind(target);
    },
  });

test('only a released debit with a live crossing schedules its indexed pair', async () => {
  const { env, before, maker, taker, ask, input, book, oneSided } = await crossed();
  const pending = before.accounts.get(maker.id)?.pendingFrame;
  assert(pending, 'Missing pending maker frame before ACK');
  const hash = pending.stateHash;
  const acknowledged = new Map([[maker.id, hash]]);
  const after = createEntityFrameCandidateState(before);
  const current = getTestAccountForWrite(after, maker.id);
  const tx = await input();
  assert(tx.type === 'accountInput', 'Expected the signed Account input');
  const accepted = await applyAccountInput(createAccountConsensusContext(env), current, tx.data);
  expect(accepted.ok).toBe(true);
  const project = (state: EntityState, pair: typeof book) => {
    const ext = state.orderbookExt;
    assert(ext, 'Missing indexed H1 orderbook');
    return {
      ...state,
      accounts: indexedOnly(state.accounts),
      orderbookExt: {
        ...ext,
        orderPairs: indexedOnly(ext.orderPairs),
        books: indexedOnly(new Map([['1/2', { ...pair, orders: indexedOnly(pair.orders) }]])),
      },
    };
  };
  const initial = project(before, book);
  const committed = project(after, book);
  expect(releasedSamePairs(initial, committed, new Map([[taker.id, hash]]))).toEqual([]);
  expect(releasedSamePairs(initial, committed, new Map([[maker.id, 'stale']]))).toEqual([]);
  expect(releasedSamePairs(initial, initial, acknowledged)).toEqual([]);
  expect(releasedSamePairs(initial, project(after, oneSided), acknowledged)).toEqual([]);
  expect(releasedSamePairs(initial, committed, acknowledged)).toEqual(['1/2']);
  const missing = project(after, book);
  missing.orderbookExt.books = new Map();
  expect(() => releasedSamePairs(initial, missing, acknowledged)).toThrow('ORDERBOOK_CACHE_MISMATCH');
  current.mempool = [swapResolveTx(ask)];
  expect(releasedSamePairs(initial, committed, acknowledged)).toEqual([]);
});

test('releasedSamePairs wakes a crossed resting pair on an ACK for a pending frame with no debits and headroom > 0', async () => {
  const { before, maker, book } = await crossed();
  const pending = before.accounts.get(maker.id)?.pendingFrame;
  assert(pending, 'Missing pending maker frame before ACK');
  const noDebitBefore = createEntityFrameCandidateState(before);
  const makerBefore = getTestAccountForWrite(noDebitBefore, maker.id);
  makerBefore.pendingFrame = { ...pending, accountTxs: [{ type: 'add_delta', data: { tokenId: 1 } }] };
  const noDebitAfter = createEntityFrameCandidateState(noDebitBefore);
  const makerAfter = getTestAccountForWrite(noDebitAfter, maker.id);
  makerAfter.pendingFrame = undefined;
  expect(makerBefore.mempool.length).toBe(0);
  expect(releasedSamePairs(noDebitBefore, noDebitAfter, new Map([[maker.id, pending.stateHash]]))).toEqual(['1/2']);
  expect(book.orders.size).toBeGreaterThan(0);
});

// The worker executor keeps same-frame Account work out of `mempool` until the frame ends.
test.each([0, 1])('a payment queued in the same frame takes its capacity before matching, workers=%d', async workers => {
  const { env, before, hub, maker, ask, input } = await crossed(offer => offer.wantAmount);
  for (const replica of env.state.jReplicas.values()) {
    Object.assign(replica, {
      blockNumber: 0n, stateRoot: null, mempool: [], blockDelayMs: 0, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 },
    });
  }
  const payment = prepareLocallyAuthoredEntityTxs(env, before, hub.signer, [{
    type: 'directPayment',
    data: { targetEntityId: maker.id, tokenId: ask.wantTokenId, amount: 1n, route: [hub.id, maker.id], deliveryMode: 'direct' },
  }]);
  const batch = [...payment, await input()];
  const apply = () => applyEntityFrameWithMaterializedTestInfraContext(env, before, batch);
  const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : undefined;
  try {
    const { newState } = await runAccountAuthorityEntityStage(env, authority ? {
      ownerEntityId: hub.id, ownerSignerId: hub.signer, provider: authority.provider,
      occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
    } : null, apply);
    expect(matchedBook(newState).updated.tradeCount).toBe(0);
    const account = newState.accounts.get(maker.id);
    expect(account?.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['direct_payment', 'swap_resolve']);
    expect(account?.mempool).toEqual([]);
  } finally {
    await authority?.close();
  }
});
