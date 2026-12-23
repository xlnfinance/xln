import { describe, expect, test } from 'bun:test';
import type { FaucetAccountSnapshot } from './test-money';

const ensureDom = (): void => {
  const g = globalThis as Record<string, unknown> & { localStorage?: Storage; document?: Document };
  if (g['__XLN_UI_DIAGNOSTICS__'] === undefined) g['__XLN_UI_DIAGNOSTICS__'] = false;
  if (!g.document) {
    g.document = {
      documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
      head: { appendChild: () => {} },
      querySelector: () => null,
      createElement: () => ({ rel: '', href: '' }),
    } as unknown as Document;
  }
  if (g.localStorage) return;
  const map = new Map<string, string>();
  g.localStorage = {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: key => map.get(key) ?? null,
    key: index => [...map.keys()][index] ?? null,
    removeItem: key => { map.delete(key); },
    setItem: (key, value) => { map.set(key, String(value)); },
  };
};

ensureDom();
const { expectedRebalanceFeeBound, faucetHub, needsFaucetCredit, isFaucetDeliveryConfirmed } = await import('./test-money');

const AMOUNT = 100_000_000n;
const EXACT_REBALANCE_FEE = 150_000n;

const snap = (
  currentHeight: number,
  balance: bigint,
  requestedRebalance = 0n,
  outCollateral = 0n,
  jNonce = 0,
): FaucetAccountSnapshot => ({
  currentHeight,
  balance,
  outPeerCredit: balance,
  requestedRebalance,
  outCollateral,
  jNonce,
});

test('a local opening cannot receive a faucet payment before the first hub commitment', () => {
  const pending = { isHub: true, disputed: false, frameHeight: 0 };
  const ready = { ...pending, frameHeight: 1 };
  const blocked = [pending, { ...ready, disputed: true }, { ...ready, isHub: false }];
  expect(faucetHub(blocked)).toBeUndefined();
  expect(faucetHub([...blocked, ready])).toBe(ready);
});

test('a saved zero-limit account offers an exact grant only after the opening frame settles', () => {
  const settled = { mempoolCount: 0 };
  expect(needsFaucetCredit(settled, 0n, AMOUNT)).toBe(true);
  expect(needsFaucetCredit(settled, AMOUNT - 1n, AMOUNT)).toBe(true);
  expect(needsFaucetCredit(settled, AMOUNT, AMOUNT)).toBe(false);
  expect(needsFaucetCredit({ mempoolCount: 1 }, 0n, AMOUNT)).toBe(false);
  expect(needsFaucetCredit({ ...settled, pendingFrame: {} }, 0n, AMOUNT)).toBe(false);
});

describe('isFaucetDeliveryConfirmed', () => {
  test('requires a new committed Account frame height', () => {
    expect(isFaucetDeliveryConfirmed(snap(10, 0n), snap(10, AMOUNT), AMOUNT, EXACT_REBALANCE_FEE)).toBe(false);
    expect(isFaucetDeliveryConfirmed(snap(10, 0n), snap(11, AMOUNT), AMOUNT, EXACT_REBALANCE_FEE)).toBe(true);
    expect(isFaucetDeliveryConfirmed(snap(18, 400_000_000n), snap(19, 500_000_000n), AMOUNT, EXACT_REBALANCE_FEE)).toBe(true);
  });

  test('rejects unchanged balance and unrelated $85 credits outside the exact rebalance fee bound', () => {
    const before = snap(18, 400_000_000n);
    expect(isFaucetDeliveryConfirmed(before, snap(19, 400_000_000n, 400_000_000n), AMOUNT, EXACT_REBALANCE_FEE)).toBe(false);
    expect(isFaucetDeliveryConfirmed(before, snap(19, 485_000_000n, 0n, 0n, 1), AMOUNT, EXACT_REBALANCE_FEE)).toBe(false);
    expect(isFaucetDeliveryConfirmed(before, snap(19, 499_850_000n), AMOUNT, EXACT_REBALANCE_FEE)).toBe(false);
  });

  test('confirms 5th faucet click when auto-rebalance deducts the exact $0.15 fee ($499.85)', () => {
    const before = snap(18, 400_000_000n);
    expect(
      isFaucetDeliveryConfirmed(before, snap(20, 499_850_000n, 499_850_000n), AMOUNT, EXACT_REBALANCE_FEE),
    ).toBe(true);
    expect(
      isFaucetDeliveryConfirmed(before, snap(21, 499_850_000n, 0n, 499_850_000n, 1), AMOUNT, EXACT_REBALANCE_FEE),
    ).toBe(true);
  });

  test('clamps pathological fee bounds at or above faucet amount', () => {
    const before = snap(18, 400_000_000n);
    expect(isFaucetDeliveryConfirmed(before, snap(19, 400_000_000n, 400_000_000n), AMOUNT, AMOUNT)).toBe(false);
    expect(isFaucetDeliveryConfirmed(before, snap(19, 499_850_000n, 499_850_000n), AMOUNT, AMOUNT)).toBe(false);
  });

  test('returns 0n fee bound without counterparty policy and tracks policy increase on latest doc', () => {
    const owner = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const docWithoutCounterpartyPolicy = {
      currentFrame: { timestamp: 2_000 },
      state: { leftEntity: owner, rebalanceFeePolicies: new Map() },
      shadow: {
        rebalance: {
          policy: new Map([[1, { softLimit: 400_000_000n, rebalanceChunk: 100_000_000n, maxAcceptableFee: 250_000n }]]),
        },
      },
    } as unknown as Parameters<typeof expectedRebalanceFeeBound>[0];
    expect(expectedRebalanceFeeBound(docWithoutCounterpartyPolicy, owner, 500_000_000n)).toBe(0n);

    const docWithIncreasedCounterpartyPolicy = {
      currentFrame: { timestamp: 2_000 },
      state: {
        leftEntity: owner,
        rebalanceFeePolicies: new Map([[
          1,
          {
            right: {
              policyVersion: 2,
              baseFee: 0n,
              gasFee: 0n,
              liquidityFeeBps: 5n,
              noticePeriodSeconds: 60,
              updatedAt: 1_000,
              effectiveAt: 1_000,
            },
          },
        ]]),
      },
    } as unknown as Parameters<typeof expectedRebalanceFeeBound>[0];
    const increasedBound = expectedRebalanceFeeBound(docWithIncreasedCounterpartyPolicy, owner, 500_000_000n);
    expect(increasedBound).toBe(250_000n);
    expect(isFaucetDeliveryConfirmed(snap(18, 400_000_000n), snap(20, 499_750_000n, 499_750_000n), AMOUNT, increasedBound)).toBe(true);
  });
});
