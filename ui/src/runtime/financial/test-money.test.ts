import { describe, expect, test } from 'bun:test';
import { asTokenId } from '@xln/core/protocol/units';
import { catalog, lane, limitsOf, usdReferenceTokens } from '../../testing/account';
import type { WalletView } from '../views';
import type { FaucetAccountSnapshot } from './test-money';

const ensureDom = (): void => {
  const g = globalThis as Record<string, unknown> & { localStorage?: Storage; document?: Document };
  if (g['__XLN_UI_DIAGNOSTICS__'] === undefined) g['__XLN_UI_DIAGNOSTICS__'] = false;
  if (!g.document) {
    g.document = { querySelectorAll: () => [],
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
const { expectedRebalanceFeeBound, faucetHub, needsFaucetCredit, isFaucetDeliveryConfirmed, receiveTestMoney } = await import('./test-money');
const { CreditLimitFullError } = await import('./credit-limit');
const { useApp } = await import('../store');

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

test('the button names the own limit at once, before it asks the hub for money that the wallet would refuse', async () => {
  const dollars = 1_000_000n;
  // The hub owes 100 USDC, and the line of the token itself is wide open.
  const tokens = [lane(1, { offdelta: 100n * dollars, rightCreditLimit: 10_000n * dollars })];
  const press = async (limit: bigint | null, caps: Record<number, bigint> = {}): Promise<unknown> => receiveTestMoney({
    entityId: `0x${'11'.repeat(32)}`,
    frame: { activeEntity: { core: { config: { jurisdiction: { chainId: 31337, usdReferenceTokens } } } } },
    accounts: [{ counterpartyId: `0x${'22'.repeat(32)}`, label: 'H1', isHub: true, disputed: false, frameHeight: 1, tokens,
      creditorPolicy: limitsOf(tokens, limit, { caps }) }],
  } as unknown as WalletView, () => {}).catch((failure: unknown) => failure);
  const known = useApp.getState().tokenCatalog;
  useApp.setState({ tokenCatalog: [...catalog] });
  try {
    for (const refused of [await press(150n * dollars), await press(null, { 1: 199n * dollars })]) {
      expect(refused).toBeInstanceOf(CreditLimitFullError);
    }
    expect(((await press(150n * dollars)) as Error).message).toBe('H1 would owe you more than your limit of $150. Raise the limit to get more.');
    // One hundred more fits exactly, so only the engine, which this test does not load, is still asked for.
    for (const allowed of [await press(200n * dollars), await press(null, { 1: 200n * dollars }), await press(null)]) {
      expect((allowed as Error).message).toBe('Wallet runtime is not ready');
    }
  } finally {
    useApp.setState({ tokenCatalog: known });
  }
});

test('the test money of a network is its dollar, and a network without one offers none', async () => {
  const tokens = [lane(3, { offdelta: 100_000_000n, rightCreditLimit: 10_000_000_000n })];
  const press = async (references: readonly unknown[]): Promise<string> => receiveTestMoney({
    entityId: `0x${'11'.repeat(32)}`,
    frame: { activeEntity: { core: { config: { jurisdiction: { chainId: 31337, usdReferenceTokens: references } } } } },
    accounts: [{ counterpartyId: `0x${'22'.repeat(32)}`, label: 'H1', isHub: true, disputed: false, frameHeight: 1, tokens,
      creditorPolicy: limitsOf(tokens, 150_000_000n) }],
  } as unknown as WalletView, () => {}).then(() => '', (failure: Error) => failure.message);
  const known = useApp.getState().tokenCatalog;
  useApp.setState({ tokenCatalog: [...catalog] });
  try {
    // The dollar is token 3 here, and the own limit of token 3 is what stops the next hundred.
    expect(await press([usdReferenceTokens[1], usdReferenceTokens[2]])).toContain('H1 would owe you more than your limit');
    expect(await press([usdReferenceTokens[1]])).toBe('This network names no dollar asset, so it has no test money.');
  } finally {
    useApp.setState({ tokenCatalog: known });
  }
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
    expect(expectedRebalanceFeeBound(docWithoutCounterpartyPolicy, owner, 500_000_000n, asTokenId(1))).toBe(0n);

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
    const increasedBound = expectedRebalanceFeeBound(docWithIncreasedCounterpartyPolicy, owner, 500_000_000n, asTokenId(1));
    expect(increasedBound).toBe(250_000n);
    expect(isFaucetDeliveryConfirmed(snap(18, 400_000_000n), snap(20, 499_750_000n, 499_750_000n), AMOUNT, increasedBound)).toBe(true);
  });
});
