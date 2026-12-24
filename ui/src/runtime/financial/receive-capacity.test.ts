import { expect, test } from 'bun:test';
import { catalog, lane, limitsOf, lockRefusal, usdReferenceTokens } from '../../testing/account';
import { passedLimit, receiveLane, receiveUsdBreakdown } from './receive-capacity';
import { walletTokenTotals } from './token-totals';

const dollars = 1_000_000n;
const cap = 50_000n * dollars;
const remaining = 49_900_030_000n;
const weth = 10n ** 18n;
// The hub already owes this much WETH: $99.97.
const wethDebt = 39_988_000_000_000_000n;
const usd = (id: number, amount: bigint) => id === 2 ? Number(amount) * 2500 / 1e18 : Number(amount) / 1e6;

const owedWeth = lane(2, { offdelta: wethDebt, rightCreditLimit: weth + wethDebt });
const tokens = [lane(1, { rightCreditLimit: cap }), owedWeth, lane(3, { rightCreditLimit: cap })];
const account = { dispute: 'none' as const, tokens, creditorPolicy: limitsOf(tokens, cap) };

test('mixed USDC, WETH and USDT count the committed remaining USD budget once per account', () => {
  expect(receiveUsdBreakdown([account], usd).receiveUsd).toBe(49_900.03);
  expect(receiveUsdBreakdown([account, account], usd).receiveUsd).toBe(99_800.06);
  expect(receiveUsdBreakdown([account], usd, 2).receiveUsd).toBe(2500);
  expect(receiveUsdBreakdown([{ ...account, dispute: 'active' }], usd).receiveUsd).toBe(0);
  const totals = walletTokenTotals({
    accounts: [account], jurisdiction: 'Ethereum', onchain: [], reserves: [],
    debtTotals: { incoming: new Map(), outgoing: new Map() },
  });
  expect(totals.map(t => t.receiveCapacity)).toEqual([remaining, weth, remaining]);
  expect(receiveLane(owedWeth, { ...account.creditorPolicy, tokens: [] }).incoming).toBe(0n);
});

test('missing or exhausted credit still permits our repayment and collateral after holds', () => {
  const debt = lane(1, { offdelta: -10n * dollars, collateral: 20n * dollars, rightHold: 2n * dollars, rightCreditLimit: cap });
  for (const creditorPolicy of [limitsOf([debt], 0n), limitsOf([debt, owedWeth], 1n)]) {
    expect(receiveUsdBreakdown([{ ...account, tokens: [debt], creditorPolicy }], usd)).toEqual({
      inDebtUsd: 8, inCollUsd: 20, inRoomUsd: 0, receiveUsd: 28,
    });
  }
  expect(receiveLane(debt, undefined).incoming).toBe(28n * dollars);
  const creditorPolicy = limitsOf([debt], remaining);
  expect(receiveUsdBreakdown([{ ...account, tokens: [debt], creditorPolicy }], usd).receiveUsd).toBeCloseTo(49_928.03, 6);
});

test('the dollar limit bounds what a signed line alone would let in', () => {
  const incoming = (limit: bigint | null) => receiveLane(owedWeth, limitsOf([owedWeth], limit)).incoming;
  expect(incoming(null)).toBe(weth);
  expect(incoming(99_970_000n + 1250n * dollars)).toBe(weth / 2n);
  expect(incoming(99_970_000n)).toBe(0n);
  expect(incoming(1n)).toBe(0n);
  expect(receiveLane(owedWeth, undefined).incoming).toBe(0n);
});

test('the wallet names a limit of the person exactly when the engine would refuse the lock', () => {
  // The lines are wide open: the wallet raises a line by itself, so a line is never the answer here.
  const open = 10n ** 24n;
  const line = lane(2, { rightCreditLimit: open });
  const owing = lane(2, { offdelta: -weth, leftCreditLimit: weth, rightCreditLimit: open });
  const backed = lane(2, { collateral: weth, rightCreditLimit: open });
  const usdc = lane(1, { offdelta: 10n * dollars, rightCreditLimit: open });
  const share = lane(4, { rightCreditLimit: open });
  const cases: [string | null, Parameters<typeof lockRefusal>][] = [
    // At $2,500 the limit of $50,000 is exactly 20 WETH.
    [null, [[line], cap, {}, 2, 20n * weth]],
    ['$50,000', [[line], cap, {}, 2, 20n * weth + 1n]],
    ['$50,000', [[line, usdc], cap, {}, 2, 20n * weth]],
    // Our own debt and the collateral come back first and are no new debt of the hub.
    [null, [[owing], cap, {}, 2, 21n * weth]],
    ['$50,000', [[owing], cap, {}, 2, 21n * weth + 1n]],
    [null, [[backed], cap, {}, 2, 21n * weth]],
    ['$50,000', [[backed], cap, {}, 2, 21n * weth + 1n]],
    [null, [[line], null, { 2: 2n * weth }, 2, 2n * weth]],
    ['2 WETH', [[line], null, { 2: 2n * weth }, 2, 2n * weth + 1n]],
    // A limit that is already passed stops every other token too.
    ['5 USDC', [[line, usdc], null, { 1: 5n * dollars }, 2, 1n]],
    ['$5', [[share, usdc], 5n * dollars, {}, 4, 1n]],
    // A token without a rate has no dollars to count.
    [null, [[share, usdc], 10n * dollars, {}, 4, open / 2n]],
    [null, [[line], null, {}, 2, 21n * weth]],
  ];
  for (const [named, [tokens, limit, caps, tokenId, amount]] of cases) {
    const token = tokens.find(entry => entry.tokenId === tokenId);
    const side = { referenceTokens: usdReferenceTokens, catalog };
    expect(passedLimit(limitsOf(tokens, limit, { caps }), token, tokenId, amount, side)).toBe(named);
    expect(lockRefusal(tokens, limit, caps, tokenId, amount) === undefined).toBe(named === null);
  }
  expect(passedLimit(undefined, line, 2, weth, { referenceTokens: usdReferenceTokens, catalog })).toBeNull();
});

test('a token without a rate keeps the room of its own line beside a used up dollar limit', () => {
  const shares = lane(4, { rightCreditLimit: cap });
  const used = lane(1, { offdelta: 10n * dollars, rightCreditLimit: cap });
  const creditorPolicy = limitsOf([used, shares], 10n * dollars);
  expect(receiveLane(used, creditorPolicy).incoming).toBe(0n);
  expect(receiveLane(shares, creditorPolicy).incoming).toBe(cap);
  expect(receiveUsdBreakdown([{ ...account, tokens: [used, shares], creditorPolicy }], usd).inRoomUsd).toBe(50_000);
});
