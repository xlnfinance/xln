import { describe, expect, test } from 'bun:test';
import {
  walletLendingBalance,
  type SignedLendingAccount,
} from '../../../frontend/src/lib/utils/ui/lendingBalance';
import { walletLendingBalance as reactWalletLendingBalance } from '../../../ui/src/runtime/financial/lending-balance';
import type { AccountLendingCovenant } from '../../../core/types/account';

const ALICE = '0x0000000000000000000000000000000000000000000000000000000000000001';
const HUB = '0x0000000000000000000000000000000000000000000000000000000000000002';
const OTHER = '0x0000000000000000000000000000000000000000000000000000000000000003';

const makeCovenant = (overrides: Partial<AccountLendingCovenant> = {}): AccountLendingCovenant => ({
  kind: 'savings',
  tokenId: 1,
  creditorIsLeft: true,
  principal: 20_000n,
  interestBps: 500,
  openedAt: 1_000,
  accruedAt: 1_000,
  accruedInterest: 0n,
  interestRemainder: 0n,
  termMs: 10_000,
  lateMs: 0,
  ...overrides,
});

const makeAccount = (overrides: Partial<SignedLendingAccount> = {}): SignedLendingAccount => ({
  currentFrame: { timestamp: 6_000 },
  state: {
    leftEntity: ALICE,
    rightEntity: HUB,
    subcontracts: new Map(),
  },
  ...overrides,
});

describe('signed wallet lending balance', () => {
  test('reads precomputed signed lendingBalances with opposite signs for left and right', () => {
    const account = makeAccount({
      lendingBalances: new Map([[1, 20_500n], [2, -5_000n]]),
    });

    const aliceTotals = walletLendingBalance(ALICE, [account]);
    const hubTotals = walletLendingBalance(HUB, [account]);
    expect(aliceTotals.get(1)).toBe(20_500n);
    expect(aliceTotals.get(2)).toBe(-5_000n);
    expect(hubTotals.get(1)).toBe(-20_500n);
    expect(hubTotals.get(2)).toBe(5_000n);

    // Parity with React walletLendingBalance on the exact same AccountDoc projection
    const reactAlice = reactWalletLendingBalance({
      accounts: [{ doc: { lendingBalances: account.lendingBalances! } as never, isLeft: true }],
    });
    const reactHub = reactWalletLendingBalance({
      accounts: [{ doc: { lendingBalances: account.lendingBalances! } as never, isLeft: false }],
    });
    expect(aliceTotals).toEqual(reactAlice);
    expect(hubTotals).toEqual(reactHub);
  });

  test('derives signed savings and term-loan claims directly from subcontracts when unprojected', () => {
    const savings = makeCovenant({
      kind: 'savings',
      tokenId: 1,
      creditorIsLeft: true,
      principal: 20_000n,
      interestBps: 1_000, // 10% over 10s -> 5% = 1_000 at t=6_000
      openedAt: 1_000,
      accruedAt: 1_000,
      termMs: 10_000,
    });
    const loan = makeCovenant({
      kind: 'loan',
      tokenId: 1,
      creditorIsLeft: false, // hub is creditor, alice is borrower
      principal: 10_000n,
      interestBps: 200, // 2% over 10s -> 1% = 100 at t=6_000
      openedAt: 1_000,
      accruedAt: 1_000,
      termMs: 10_000,
    });
    const account = makeAccount({
      currentFrame: { timestamp: 6_000 },
      state: {
        leftEntity: ALICE,
        rightEntity: HUB,
        subcontracts: new Map([['sav:1', savings], ['loan:1', loan]]),
      },
    });

    // Alice net claim = +21_000 - 10_100 = +10_900; Hub net claim = -10_900
    expect(walletLendingBalance(ALICE, [account]).get(1)).toBe(10_900n);
    expect(walletLendingBalance(HUB, [account]).get(1)).toBe(-10_900n);
  });

  test('freezes accrual at disputeStartTimestamp when account has an active dispute', () => {
    const savings = makeCovenant({
      principal: 10_000n,
      interestBps: 1_000,
      openedAt: 1_000,
      accruedAt: 1_000,
      termMs: 10_000,
    });
    const disputed = makeAccount({
      currentFrame: { timestamp: 11_000 }, // maturity if not disputed
      activeDispute: { disputeStartTimestamp: 6 }, // frozen at 6_000ms -> +500 instead of +1_000
      state: {
        leftEntity: ALICE,
        rightEntity: HUB,
        subcontracts: new Map([['sav:dispute', savings]]),
      },
    });
    expect(walletLendingBalance(ALICE, [disputed]).get(1)).toBe(10_500n);
  });

  test('omits tokens whose claims net to zero across accounts and rejects foreign accounts', () => {
    const first = makeAccount({ lendingBalances: new Map([[1, 500n]]) });
    const second = makeAccount({
      lendingBalances: new Map([[1, 500n]]),
      state: { leftEntity: OTHER, rightEntity: ALICE, subcontracts: new Map() },
    });
    expect(walletLendingBalance(ALICE, [first, second]).size).toBe(0);

    const foreign = makeAccount({
      lendingBalances: new Map([[1, 100n]]),
      state: { leftEntity: HUB, rightEntity: OTHER, subcontracts: new Map() },
    });
    expect(() => walletLendingBalance(ALICE, [foreign])).toThrow('LENDING_BALANCE_OWNER_MISMATCH');
  });
});
