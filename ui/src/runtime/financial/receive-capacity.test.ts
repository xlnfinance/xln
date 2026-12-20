import { expect, test } from 'bun:test';
import { deriveDelta } from '@xln/core/account/utils';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { receiveLane, receiveUsdBreakdown, type CreditWindow } from './receive-capacity';
import { walletTokenTotals } from './token-totals';

const dollars = 1_000_000n;
const cap = 50_000n * dollars;
const remaining = 49_900_030_000n;
const usd = (id: number, amount: bigint) => id === 2 ? Number(amount) * 2500 / 1e18 : Number(amount) / 1e6;

function lane(tokenId: number, offdelta = 0n, collateral = 0n, rightHold = 0n) {
  const delta = {
    tokenId, collateral, offdelta, ondelta: 0n, rightHold,
    leftCreditLimit: cap, rightCreditLimit: tokenId === 2 ? 20n * 10n ** 18n : cap,
    leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n,
  };
  const derived = deriveDelta(delta, true);
  return { tokenId, delta, derived, signed: accountNetBalance(derived) };
}

const tokens = [lane(1, 4n), lane(2, 39_988_000_000_000_000n), lane(3)];
const policy: CreditWindow = {
  usdCreditLimitMinor: cap, usdRemainingMinor: remaining, reduceOnly: false,
  tokens: tokens.map(({ tokenId, derived }) => {
    const credit = tokenId === 2 ? 10n ** 18n : remaining;
    return {
      tokenId, peerCreditLimitMinor: derived.peerCreditLimit, debtMinor: derived.outPeerCredit,
      hardLimitMinor: null, usdMinor: null, quoteUpdatedAt: null, quoteStatus: 'unexposed',
      additionalCreditMinor: credit, availableReceiveMinor: credit,
    };
  }),
};
const account = { dispute: 'none' as const, tokens, creditorPolicy: policy };

test('mixed USDC, WETH and USDT count the committed remaining USD budget once per account', () => {
  expect(receiveUsdBreakdown([account], usd).receiveUsd).toBe(49_900.03);
  expect(receiveUsdBreakdown([account, account], usd).receiveUsd).toBe(99_800.06);
  expect(receiveUsdBreakdown([account], usd, 2).receiveUsd).toBe(2500);
  expect(receiveUsdBreakdown([{ ...account, dispute: 'active' }], usd).receiveUsd).toBe(0);
  const totals = walletTokenTotals({
    accounts: [account], jurisdiction: 'Ethereum', onchain: [], reserves: [],
    debtTotals: { incoming: new Map(), outgoing: new Map() },
  });
  expect(totals.map(t => t.receiveCapacity)).toEqual([remaining, 10n ** 18n, remaining]);
  expect(receiveLane(tokens[1]!, { ...policy, tokens: [] }).incoming).toBe(0n);
});

test('missing or exhausted credit still permits our repayment and collateral after holds', () => {
  const debt = lane(1, -10n * dollars, 20n * dollars, 2n * dollars);
  for (const creditorPolicy of [
    { ...policy, usdRemainingMinor: null },
    { ...policy, usdRemainingMinor: 0n },
    { ...policy, reduceOnly: true },
  ]) {
    expect(receiveUsdBreakdown([{ ...account, tokens: [debt], creditorPolicy }], usd)).toEqual({
      inDebtUsd: 8, inCollUsd: 20, inRoomUsd: 0, receiveUsd: 28,
    });
  }
  expect(receiveLane(debt, undefined).incoming).toBe(28n * dollars);
  const creditorPolicy = {
    ...policy,
    tokens: [{ ...policy.tokens[0]!, availableReceiveMinor: remaining + 28n * dollars }],
  };
  expect(receiveUsdBreakdown([{ ...account, tokens: [debt], creditorPolicy }], usd).receiveUsd).toBeCloseTo(49_928.03, 6);
});

test('swap inbound room caps raw inCapacity with creditorPolicy for both target and hub lanes', () => {
  const token = lane(2, 39_988_000_000_000_000n);
  expect(token.derived.inCapacity).toBeGreaterThan(10n ** 18n);
  expect(receiveLane({ tokenId: token.tokenId, delta: token.delta, derived: token.derived, signed: 0n }, policy).incoming).toBe(10n ** 18n);
  expect(receiveLane(token, { ...policy, reduceOnly: true }).incoming).toBe(0n);
  expect(receiveLane(token, { ...policy, usdRemainingMinor: 0n }).incoming).toBe(0n);
  expect(receiveLane(token, undefined).incoming).toBe(0n);
});
