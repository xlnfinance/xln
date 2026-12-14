import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import {
  accountTransitionView,
  beginAccountTransition,
  publishAccountTransition,
} from '../../account/state/candidate-overlay';
import { createDefaultDelta } from '../../account/state/delta';
import { handleSwapResolve } from '../../account/tx/handlers/swap/resolve';
import { markWorkingOrderbookOffer, normalizeSwapOfferForOrderbook } from '../../books/swap/swap-execution';
import { createOrderbookExtState, getStaticSwapTokenDimensions } from '../../books/swap/types';
import type { AccountTxTarget } from '../../entity/tx/handlers/account/orderbook/queue';
import { processSameOrderbookOffer } from '../../entity/tx/handlers/account/orderbook/same/offer';
import { createSameOrderbookPass } from '../../entity/tx/handlers/account/orderbook/same/pass';
import {
  addr,
  entity,
  makeState,
  makeJurisdiction,
  makeAccount,
  openWritableEntityAccounts,
  putTestAccountDelta,
  putTestAccountSwapOffer,
} from '../helpers/cross-j';
import { catalogTokenRegistry } from '../helpers/j-replica';

const hub = entity('11');
const seller = entity('22');
const buyer = entity('33');
const otherBuyer = entity('44');
const base = 10n ** 18n;
const quote = 2500_000000n;
type Order = readonly [id: string, account: string, quoteToken: 1 | 3, units?: bigint, tif?: 0 | 1 | 2];

const match = (orders: Order[], capacity: bigint, accountTxs: AccountTxTarget[] = []) => {
  const jurisdiction = makeJurisdiction('Testnet', 31337, 'dd', 'ee');
  const hubState = makeState(hub, addr('11'), jurisdiction);
  const ext = createOrderbookExtState({
    entityId: hub,
    name: 'Hub',
    minTradeSize: 0n,
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: hub,
    supportedPairs: ['1/2', '2/3'],
    spreadDistribution: { makerBps: 0, takerBps: 10000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  });
  hubState.orderbookExt = ext;
  const accounts = openWritableEntityAccounts(hubState);
  const offers = orders.map(([offerId, accountId, token, units = 1n, timeInForce = 0], index) => {
    const ask = accountId === seller;
    const giveTokenId = ask ? 2 : token;
    const wantTokenId = ask ? token : 2;
    const giveAmount = units * (ask ? base : quote);
    const wantAmount = units * (ask ? quote : base);
    const offer = normalizeSwapOfferForOrderbook(
      {
        offerId,
        fromEntity: hub,
        toEntity: accountId,
        makerIsLeft: false,
        createdHeight: index + 1,
        giveTokenId,
        wantTokenId,
        ...getStaticSwapTokenDimensions(giveTokenId, wantTokenId),
        giveAmount,
        wantAmount,
        minNetReceive: wantAmount,
        maxFee: 0n,
        timeInForce,
      },
      accountId,
    );
    let account = accounts.get(accountId);
    if (account === undefined) {
      account = makeAccount(hub, accountId, { chainId: 31337, depositoryAddress: addr('dd') });
      for (const tokenId of [1, 2, 3]) {
        putTestAccountDelta(account, {
          ...createDefaultDelta(tokenId),
          leftCreditLimit: capacity * (tokenId === 2 ? base : quote),
          rightCreditLimit: 10n ** 30n,
        });
      }
      accounts.set(accountId, account);
    }
    const delta = account.state.deltas.get(giveTokenId);
    assert(delta, `Missing delta for token ${giveTokenId} on order ${offerId}`);
    putTestAccountDelta(account, { ...delta, rightHold: delta.rightHold + giveAmount });
    putTestAccountSwapOffer(account, { ...offer, quantizedGive: giveAmount, quantizedWant: wantAmount });
    const working = markWorkingOrderbookOffer(offer);
    assert(working.orderbookKind === 'same-jurisdiction', `Expected a local offer for ${offerId}`);
    return working;
  });
  const pass = createSameOrderbookPass({
    hubState,
    ext,
    sameAccountSwapOffers: offers,
    minTradeSize: 0n,
    swapTakerFeeBps: 0,
    tokenDecimals: new Map(catalogTokenRegistry.map(t => [t.tokenId, t.decimals])),
    bookCache: new Map(),
    bookUpdates: [],
    accountTxs,
    queuedSwapResolutions: new Set(),
  });
  for (const offer of offers) processSameOrderbookOffer(pass, offer);
  return { accounts, books: pass.bookCache, accountTxs };
};

test('FOK releases both reservations, queued debits follow account and token across pairs', async () => {
  const { accounts, books, accountTxs } = match(
    [
      ['first', seller, 1],
      ['second', seller, 1],
      ['fok', buyer, 1, 2n, 2],
      ['retry', buyer, 1],
      ['other-ask', seller, 3],
      ['spent', buyer, 3],
      ['fresh', otherBuyer, 3],
    ],
    1n,
  );
  const primary = books.get('1/2');
  const secondary = books.get('2/3');
  assert(primary && secondary, 'Expected books for both pairs 1/2 and 2/3');
  expect(primary.tradeCount).toBe(1);
  expect(secondary.tradeCount).toBe(1);
  const resolved: [string, bigint | string | undefined][] = [];
  for (const { accountId, tx } of accountTxs) {
    assert(tx.type === 'swap_resolve', `Expected a swap resolution for ${accountId}`);
    resolved.push([tx.data.offerId, tx.data.executionWantAmount ?? tx.data.comment]);
    const account = accounts.get(accountId);
    assert(account, `Missing account for resolution of ${tx.data.offerId}`);
    const transition = beginAccountTransition(account);
    expect((await handleSwapResolve(accountTransitionView(transition), tx, true, 2)).ok).toBe(true);
    publishAccountTransition(account, transition);
  }
  expect(resolved).toStrictEqual([
    ['fok', 'post-only-reject:FOK cannot fill entirely'],
    ['first', quote],
    ['retry', base],
    ['spent', 'counterparty-capacity'],
    ['other-ask', quote],
    ['fresh', base],
  ]);
  const sellerAccount = accounts.get(seller);
  assert(sellerAccount, 'Missing seller account after matching');
  expect([...sellerAccount.state.swapOffers.keys()]).toEqual(['second']);
  const balances: [string, [bigint, bigint, bigint]][] = [
    [seller, [-quote, 2n * base, -quote]],
    [buyer, [quote, -base, 0n]],
    [otherBuyer, [0n, -base, quote]],
  ];
  for (const [id, amounts] of balances) {
    const account = accounts.get(id);
    assert(account, `Missing account for balance checks on ${id}`);
    for (const [index, offdelta] of amounts.entries()) {
      const tokenId = index + 1;
      const delta = account.state.deltas.get(tokenId);
      assert(delta, `Missing resulting delta for token ${tokenId} on ${id}`);
      expect(delta).toStrictEqual({
        ...createDefaultDelta(tokenId),
        leftCreditLimit: tokenId === 2 ? base : quote,
        rightCreditLimit: 10n ** 30n,
        offdelta,
        rightHold: id === seller && tokenId === 2 ? base : 0n,
      });
    }
  }
});

test('successive commands read each published resolve once and never double-charge a preview', () => {
  const reads: number[] = [];
  const queue = new Proxy<AccountTxTarget[]>([], {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads.push(Number(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const trades = 16;
  const orders: Order[] = [];
  for (let i = 0; i < trades; i++) orders.push([`ask-${i}`, seller, 1], [`bid-${i}`, buyer, 1]);
  const { books } = match(orders, BigInt(trades), queue);
  const book = books.get('1/2');
  assert(book, 'Missing 1/2 book after the sequential matches');
  expect(book.tradeCount).toBe(trades);
  expect(queue).toHaveLength(2 * trades);
  // The last two resolves have no subsequent command to consume them.
  expect(reads).toHaveLength(2 * (trades - 1));
  expect(reads).toEqual(Array.from({ length: 2 * (trades - 1) }, (_, i) => i));
});
