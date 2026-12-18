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
import { replaceOrderbookPair } from '../../books/swap';
import { createOrderbookExtState, getStaticSwapTokenDimensions } from '../../books/swap/types';
import { processOrderbookSwaps } from '../../entity/tx/handlers/account/orderbook';
import type { AccountTxTarget } from '../../entity/tx/handlers/account/orderbook/queue';
import { processSameOrderbookOffer } from '../../entity/tx/handlers/account/orderbook/same/offer';
import { createSameOrderbookPass } from '../../entity/tx/handlers/account/orderbook/same/pass';
import type { AccountReplica } from '../../types/account';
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
import { catalogTokenRegistry, catalogUsdReferenceTokens } from '../helpers/j-replica';

const hub = entity('11');
const seller = entity('22');
const buyer = entity('33');
const otherBuyer = entity('44');
const otherSeller = entity('55');
const base = 10n ** 18n;
const quote = 2500_000000n;
type Order = readonly [id: string, account: string, quoteToken: 1 | 3, units?: bigint, tif?: 0 | 1 | 2];

type MatchOptions = { minTradeSize?: bigint; prepare?: (accounts: Map<string, AccountReplica>) => void };
const match = (
  orders: Order[],
  capacity: bigint,
  accountTxs: AccountTxTarget[] = [],
  { minTradeSize = 0n, prepare }: MatchOptions = {},
) => {
  const jurisdiction = makeJurisdiction('Testnet', 31337, 'dd', 'ee');
  const hubState = makeState(hub, addr('11'), jurisdiction);
  const ext = createOrderbookExtState({
    entityId: hub,
    name: 'Hub',
    minTradeSize,
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: hub,
    supportedPairs: ['1/2', '2/3'],
    spreadDistribution: { makerBps: 0, takerBps: 10000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  });
  hubState.orderbookExt = ext;
  const accounts = openWritableEntityAccounts(hubState);
  const offers = orders.map(([offerId, accountId, token, units = 1n, timeInForce = 0], index) => {
    const ask = accountId === seller || accountId === otherSeller;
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
    minTradeSize,
    swapTakerFeeBps: 0,
    tokenDecimals: new Map(catalogTokenRegistry.map(t => [t.tokenId, t.decimals])),
    anchoredTokenIds: new Set(catalogUsdReferenceTokens.map(row => row.tokenId)),
    bookCache: new Map(),
    bookUpdates: [],
    accountTxs,
    queuedSwapResolutions: new Set(),
    stagedAccountTxs: () => [],
  });
  prepare?.(accounts);
  for (const offer of offers) processSameOrderbookOffer(pass, offer);
  return { hubState, ext, accounts, books: pass.bookCache, accountTxs };
};

const settle = async (accounts: Map<string, AccountReplica>, { accountId, tx }: AccountTxTarget) => {
  assert(tx.type === 'swap_resolve', `Expected a swap resolution for ${accountId}`);
  const account = accounts.get(accountId);
  assert(account, `Missing account for resolution of ${tx.data.offerId}`);
  const transition = beginAccountTransition(account);
  expect((await handleSwapResolve(accountTransitionView(transition), tx, true, 2)).ok).toBe(true);
  publishAccountTransition(account, transition);
  return tx;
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
  for (const entry of accountTxs) {
    const { data } = await settle(accounts, entry);
    resolved.push([data.offerId, data.executionWantAmount ?? data.comment]);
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

// Entry gates (minimum size, price band) bind new offers only. A partial fill may rest below the
// minimum, and re-judging that committed row when its counterparty is released would halt the Hub.
test('a resumed resting order trades after a partial fill left it below the minimum trade size', async () => {
  const { hubState, ext, accounts, books, accountTxs } = match(
    [
      ['held', seller, 1, 2n],
      ['filler', otherSeller, 1, 2n],
      ['bid', buyer, 1, 3n],
    ],
    5n,
    [],
    {
      minTradeSize: 2n * quote,
      prepare: accounts => {
        const held = accounts.get(seller);
        assert(held, 'Missing seller account before matching');
        held.pendingFrame = {
          ...held.currentFrame,
          accountTxs: [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 0n } }],
        };
      },
    },
  );
  for (const entry of accountTxs) await settle(accounts, entry);
  const book = books.get('1/2');
  assert(book, 'Missing 1/2 book after the partial fill');
  expect([...book.orders.values()].map(row => row.orderId)).toEqual([`${seller}:held`, `${buyer}:bid`]);
  expect(accounts.get(buyer)?.state.swapOffers.get('bid')?.giveAmount).toBe(quote);
  replaceOrderbookPair(ext, '1/2', book);

  delete accounts.get(seller)?.pendingFrame;
  const resumed = processOrderbookSwaps(hubState, [], {
    tokenRegistry: catalogTokenRegistry,
    resumeSamePairIds: ['1/2'],
  });
  expect(resumed.accountTxs.map(({ accountId, tx }) => [accountId, tx.type === 'swap_resolve' && tx.data.executionWantAmount]))
    .toEqual([[seller, quote], [buyer, base]]);
  expect([...(resumed.bookUpdates[0]?.book.orders.keys() ?? [])]).toEqual([`${seller}:held`]);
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

// Account state is fixed while one pass matches, so a maker found waiting for an ACK stays that
// way for every later taker. Judging it again per taker made matching quadratic in book depth.
test('a maker waiting for an ACK is judged once however many takers pass it', () => {
  const pendingFrameReads = (bids: number): number => {
    let reads = 0;
    const orders: Order[] = [['held', seller, 1]];
    for (let i = 0; i < bids; i++) orders.push([`bid-${i}`, buyer, 1]);
    const { books, accountTxs } = match(orders, BigInt(bids), [], {
      prepare: accounts => {
        const held = accounts.get(seller);
        assert(held, 'Missing seller account before matching');
        const pendingFrame = {
          ...held.currentFrame,
          accountTxs: [{ type: 'set_credit_limit' as const, data: { tokenId: 1, amount: 0n } }],
        };
        Object.defineProperty(held, 'pendingFrame', {
          configurable: true,
          enumerable: true,
          get: () => {
            reads += 1;
            return pendingFrame;
          },
        });
      },
    });
    const book = books.get('1/2');
    assert(book, 'Missing 1/2 book after the bids rested');
    expect(book.tradeCount).toBe(0);
    expect(book.orders.size).toBe(bids + 1);
    expect(accountTxs).toHaveLength(0);
    return reads;
  };
  const once = pendingFrameReads(1);
  expect(once).toBeGreaterThan(0);
  expect(pendingFrameReads(8)).toBe(once);
});
