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
const { isFaucetDeliveryConfirmed } = await import('./test-money');

const AMOUNT = 100_000_000n;
const MAX_FEE = 15_000_000n;

const snap = (
  balance: bigint,
  requestedRebalance = 0n,
  outCollateral = 0n,
  jNonce = 0,
): FaucetAccountSnapshot => ({ balance, requestedRebalance, outCollateral, jNonce });

describe('isFaucetDeliveryConfirmed', () => {
  test('confirms exact $100 delivery before and after prior balances', () => {
    expect(isFaucetDeliveryConfirmed(snap(0n), snap(AMOUNT), AMOUNT, MAX_FEE)).toBe(true);
    expect(isFaucetDeliveryConfirmed(snap(400_000_000n), snap(500_000_000n), AMOUNT, MAX_FEE)).toBe(true);
  });

  test('rejects unchanged balance even if rebalance state changes', () => {
    expect(isFaucetDeliveryConfirmed(snap(400_000_000n), snap(400_000_000n, 400_000_000n), AMOUNT, MAX_FEE)).toBe(false);
    expect(isFaucetDeliveryConfirmed(snap(400_000_000n), snap(499_850_000n), AMOUNT, MAX_FEE)).toBe(false);
  });

  test('confirms 5th faucet click when auto-rebalance fee reduces net balance to $499.85', () => {
    const before = snap(400_000_000n);
    expect(
      isFaucetDeliveryConfirmed(before, snap(499_850_000n, 499_850_000n), AMOUNT, MAX_FEE),
    ).toBe(true);
    expect(
      isFaucetDeliveryConfirmed(before, snap(499_850_000n, 0n, 499_850_000n, 1), AMOUNT, MAX_FEE),
    ).toBe(true);
  });

  test('clamps pathological fee bounds at or above faucet amount', () => {
    const before = snap(400_000_000n);
    expect(
      isFaucetDeliveryConfirmed(before, snap(400_000_000n, 400_000_000n), AMOUNT, AMOUNT),
    ).toBe(false);
    expect(
      isFaucetDeliveryConfirmed(before, snap(499_850_000n, 499_850_000n), AMOUNT, AMOUNT),
    ).toBe(false);
  });
});
