import { expect, test } from 'bun:test';
import { deriveDelta } from '@xln/core/account/utils';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { accountScale, geometry, position } from './position';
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
