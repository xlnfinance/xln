import { expect, test } from 'bun:test';
import { deriveDelta } from '@xln/core/account/utils';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { lane as laneOf, limitsOf } from '../../testing/account';
import { accountScale, cappedPosition, geometry, position } from './position';
import { recovery } from './recovery';

function lane(isLeft: boolean, tokenId = 1, offdelta = 14n) {
  const delta = {
    tokenId,
    collateral: 24n,
    ondelta: 24n,
    offdelta,
    leftCreditLimit: 5n,
    rightCreditLimit: 23n,
    leftAllowance: 2n,
    leftHold: 1n,
    rightAllowance: 0n,
    rightHold: 10n,
  };
  const derived = deriveDelta(delta, isLeft);
  return { tokenId, delta, derived, signed: accountNetBalance(derived) };
}

test('markers use gross segments while capacity already excludes holds and allowances', () => {
  const left = position(lane(true), false);
  const right = position(lane(false), false);
  expect(left.parts).toEqual([5n, 24n, 14n, 0n, 0n, 9n]);
  expect(right.parts).toEqual(left.parts.toReversed());
  expect(left.out).toBe(40n);
  expect(left.incoming).toBe(0n);
  expect(right.out).toBe(left.incoming);
  expect(right.incoming).toBe(left.out);
  expect(position(lane(false), true)).toMatchObject({ out: 0n, incoming: 0n, signed: -14n });
  expect(geometry(left, left)).toMatchObject({ left: 0n, span: 52n, marker: 43n });
  expect(geometry({ ...left, parts: left.parts.map(() => 0n) }, left)).toBeNull();
});

test('different decimals share an exact axis and unpriced assets do not disappear into a zero', () => {
  const tokens = [lane(true, 1, 1000000n), lane(false, 3, 10n ** 18n)];
  const catalog = [
    { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
    { tokenId: asTokenId(3), symbol: 'USDT', name: 'Tether', decimals: asTokenDecimals(18) },
  ];
  expect(accountScale(tokens, false, catalog.slice(0, 1))).toBeNull();
  expect(
    accountScale(
      tokens,
      false,
      catalog.map(item => ({ ...item, symbol: 'UNKNOWN' })),
    ),
  ).toBeNull();
  const scale = accountScale(tokens, false, catalog);
  if (!scale) throw new Error('Expected a priced account');
  expect(scale.total.parts[2]).toBe(scale.total.parts[3]);
  expect(scale.usd(scale.total.signed)).toBe('<$0.01');
  for (const row of scale.rows) {
    const g = geometry(row, scale.total);
    if (!g) throw new Error('Expected an active lane');
    expect(g.left + row.parts.slice(0, 3).reduce((sum, value) => sum + value)).toBe(g.marker);
    expect(g.left + g.span <= g.max).toBe(true);
  }
});

test('a single reserve snapshot respects earlier claims and mirrors both sides', () => {
  const reserve = { amount: 11n, debt: 3n };
  expect(recovery(lane(true), true, reserve)).toMatchObject({
    collateral: 24n,
    peerNeed: 14n,
    peerFree: 8n,
    estimate: 32n,
    atRisk: 6n,
  });
  expect(recovery(lane(false), false, reserve)).toMatchObject({
    collateral: 0n,
    ourNeed: 14n,
    ourFree: 8n,
    estimate: -8n,
    unpaid: 6n,
  });
  expect(recovery(lane(true), true)).toMatchObject({ estimate: null, atRisk: null, peerFree: null });
  expect(recovery(lane(true), true, { amount: 11n, debt: 13n })).toMatchObject({ estimate: 24n, atRisk: 14n });
  expect(recovery(lane(false, 1, -10n), false)).toMatchObject({ estimate: 10n, atRisk: 0n });
});

test('one dollar limit is shared by independently usable lanes, with no doubled incoming budget', () => {
  const tokens = [1, 3].map(id => laneOf(id, { rightCreditLimit: 50_000_000_000n }));
  const catalog = [1, 3].map(id => ({
    tokenId: asTokenId(id),
    symbol: id === 1 ? 'USDC' : 'USDT',
    name: 'Dollar',
    decimals: asTokenDecimals(6),
  }));
  const scale = accountScale(tokens, false, catalog, limitsOf(tokens, 49_900_000_000n));
  if (!scale) throw new Error('missing scale');
  expect(scale.usd(scale.total.incoming)).toBe('$49,900');
  for (const row of scale.rows) {
    expect(scale.usd(row.incoming)).toBe('$49,900');
    const g = geometry(row, scale.total);
    if (!g) throw new Error('missing geometry');
    expect(g.left + g.span <= g.max).toBe(true);
  }
});

test('a cap of zero or a passed dollar limit leaves only the room that needs no new credit', () => {
  const debt = lane(false);
  const owed = lane(false, 3, -40n);
  expect(cappedPosition(debt, false, limitsOf([debt], 50_000_000_000n, { isLeft: false })).incoming).toBe(40n);
  expect(cappedPosition(debt, false, limitsOf([debt], 50_000_000_000n, { caps: { 1: 0n }, isLeft: false })).incoming).toBe(35n);
  expect(cappedPosition(debt, false, limitsOf([debt, owed], 1n, { isLeft: false })).incoming).toBe(35n);
  expect(cappedPosition(debt, true, limitsOf([debt], 50_000_000_000n, { isLeft: false })).incoming).toBe(0n);
});

test('a token without a rate adds its own room to the summary, beside the shared dollar limit', () => {
  const tokens = [1, 3, 4].map(id => laneOf(id, { rightCreditLimit: 50_000_000_000n }));
  // Token 4 calls itself USDT. That name gives it a place on the axis, never a rate in the limit.
  const catalog = tokens.map(({ tokenId }) => ({
    tokenId: asTokenId(tokenId),
    symbol: 'USDT',
    name: 'Dollar',
    decimals: asTokenDecimals(6),
  }));
  const scale = accountScale(tokens, false, catalog, limitsOf(tokens, 10_000_000n));
  if (!scale) throw new Error('missing scale');
  expect(scale.rows.map(row => scale.usd(row.incoming))).toEqual(['$10', '$10', '$50,000']);
  expect(scale.usd(scale.total.incoming)).toBe('$50,010');
  expect(scale.usd(scale.total.parts.at(-1) ?? 0n)).toBe('$50,010');
});

test('mixed 6-decimal and 18-decimal accounts scale row signed, out, and incoming amounts to USD', () => {
  const usdcDebt = {
    tokenId: 1,
    collateral: 0n,
    ondelta: 0n,
    offdelta: -1_000_000_000n,
    leftCreditLimit: 5_000_000_000n,
    rightCreditLimit: 0n,
    leftAllowance: 0n,
    leftHold: 0n,
    rightAllowance: 0n,
    rightHold: 0n,
  };
  const wethIdle = {
    tokenId: 2,
    collateral: 10n ** 18n,
    ondelta: 10n ** 18n,
    offdelta: 0n,
    leftCreditLimit: 0n,
    rightCreditLimit: 0n,
    leftAllowance: 0n,
    leftHold: 0n,
    rightAllowance: 0n,
    rightHold: 0n,
  };
  const tokens = [
    { tokenId: 1, delta: usdcDebt, derived: deriveDelta(usdcDebt, true), signed: accountNetBalance(deriveDelta(usdcDebt, true)) },
    { tokenId: 2, delta: wethIdle, derived: deriveDelta(wethIdle, true), signed: accountNetBalance(deriveDelta(wethIdle, true)) },
  ];
  const catalog = [
    { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
    { tokenId: asTokenId(2), symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) },
  ];
  const scale = accountScale(tokens, false, catalog);
  if (!scale) throw new Error('Expected mixed-decimal scale');
  expect(scale.usd(scale.rows[0]!.signed)).toBe('−$1,000');
  expect(scale.usd(scale.rows[0]!.out)).toBe('$4,000');
  expect(scale.usd(scale.rows[0]!.incoming)).toBe('$1,000');
});

test('the row and the summary count money that the peer already holds for us as its debt', () => {
  const tokens = [laneOf(2, { rightCreditLimit: 10n * 10n ** 18n, rightHold: 7n * 10n ** 18n })];
  const catalog = [
    { tokenId: asTokenId(2), symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) },
  ];
  for (const [limit, room] of [[50_000_000_000n, '$7,500'], [20_000_000_000n, '$2,500']] as const) {
    const scale = accountScale(tokens, false, catalog, limitsOf(tokens, limit));
    if (!scale) throw new Error('Expected held WETH scale');
    expect(scale.usd(scale.rows[0]!.incoming)).toBe(room);
    expect(scale.usd(scale.total.incoming)).toBe(room);
  }
});
