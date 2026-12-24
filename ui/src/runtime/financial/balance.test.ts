import { getAssetValueUsd } from '@xln/frontend/lib/components/Entity/assets/entity-asset-values';
import { describe, expect, test } from 'bun:test';
import { deriveDelta, getTokenInfo } from '../../../../core/account/utils';
import type { AccountSubcontract, Delta } from '../../../../core/types/account';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { buildLendingRepayTx, isLendingLoanRepayable, type LendingLoan } from './lending';
import { walletTokenTotals } from './token-totals';
import { signedLendingPositions, walletPositionUsd } from './lending-balance';
import { applyDebtCreated, applyDebtEnforced } from '../../../../core/entity/tx/j-events-observations/debt';
import { projectEntityCoreDoc } from '../../../../core/node/storage/read/projections';
import { compactEntityCoreForRemote } from '../../../../core/node/api/runtime-adapter/read/compact-view';
import { addr, entity, makeJurisdiction, makeState } from '../../../../core/__tests__/helpers/cross-j';

test('an unpaid shortfall is visible separately from the balance and cannot fund a payment', () => {
  const [total] = walletTokenTotals({
    onchain: [], accounts: [], jurisdiction: 'Ethereum',
    reserves: [{ tokenId: 1, amount: 950n, pending: 0n, jurisdiction: 'Ethereum' }],
    debtTotals: { incoming: new Map([[1, 50n]]), outgoing: new Map() },
  });
  expect(total?.net).toBe(950n);
  expect(total?.risk).toBe(0n);
  expect(total?.secured).toBe(0n);
  expect(total?.sendCapacity).toBe(0n);
  expect(total).toMatchObject({ accountAvailable: 0n, inDispute: 0n, awaitingRepayment: 50n });
});

test('a debt-only token stays visible as a liability with no payment capacity', () => {
  const [total] = walletTokenTotals({
    onchain: [], accounts: [], reserves: [], jurisdiction: 'Ethereum',
    debtTotals: { incoming: new Map(), outgoing: new Map([[21, 50n]]) },
  });
  expect(total).toMatchObject({ tokenId: 21, net: -50n, owed: -50n, risk: 0n, active: true, sendCapacity: 0n });
});

test('wallet debt totals include every active J debt beyond both compact view limits', () => {
  const creditor = entity('11');
  const debtor = entity('22');
  const state = makeState(creditor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  for (let tokenId = 1; tokenId <= 21; tokenId++) for (let debtIndex = 0; debtIndex < 21; debtIndex++) {
    applyDebtCreated(state, {
      type: 'DebtCreated', blockNumber: 1, transactionHash: `0x${'44'.repeat(32)}`,
      data: { creditor, debtor, tokenId, amount: '50', debtIndex, debtSeq: String((tokenId - 1) * 21 + debtIndex + 1) },
    });
  }
  const before = compactEntityCoreForRemote(projectEntityCoreDoc(state));
  expect(before.inDebtsByToken?.size).toBe(20);
  expect(before.inDebtsByToken?.get(1)?.size).toBe(20);
  expect(before.debtTotals.incoming.size).toBe(21);
  expect(before.debtTotals.incoming.get(1)).toBe(1_050n);
  expect(before.debtTotals.incoming.get(21)).toBe(1_050n);
  applyDebtEnforced(state, {
    type: 'DebtEnforced', blockNumber: 2, transactionHash: `0x${'55'.repeat(32)}`,
    data: { creditor, debtor, tokenId: 21, amountPaid: '30', remainingAmount: '20', newDebtIndex: 0 },
  });
  const after = compactEntityCoreForRemote(projectEntityCoreDoc(state));
  const totals = walletTokenTotals({ onchain: [], accounts: [], reserves: [], jurisdiction: 'Ethereum', debtTotals: after.debtTotals });
  expect(totals.find(total => total.tokenId === 21)).toMatchObject({ net: 0n, awaitingRepayment: 1_020n, active: true });
  expect(before.debtTotals.incoming.get(21)).toBe(1_050n);
});

const delta = (collateral: bigint, ondelta: bigint): Delta => ({
	tokenId: 1,
	collateral,
	ondelta,
	offdelta: 0n,
	leftCreditLimit: 0n,
	rightCreditLimit: 0n,
	leftAllowance: 0n,
	rightAllowance: 0n,
	leftHold: 0n,
	rightHold: 0n,
});

describe('wallet ownership from the canonical Account perspective', () => {
	test('only the free part of our position is available, including from the right side', () => {
		const value = { ...delta(100n, 25n), leftCreditLimit: 100n, leftHold: 10n, leftAllowance: 4n, rightHold: 70n };
		const token = (left: boolean) => {
			const derived = deriveDelta(value, left);
			return { tokenId: 1, delta: value, derived, signed: accountNetBalance(derived) };
		};
		for (const phase of ['none', 'preparing', 'queued', 'sent', 'active', 'closed'] as const) {
			const [total] = walletTokenTotals({
				accounts: [{ dispute: phase, tokens: [token(true)] }, { dispute: 'none', tokens: [token(false)] }],
				onchain: [], reserves: [], jurisdiction: 'Ethereum',
				debtTotals: { incoming: new Map(), outgoing: new Map() },
			});
			expect(total).toMatchObject({
				net: 100n, accountAvailable: phase === 'none' ? 16n : 5n,
				inDispute: phase === 'none' || phase === 'closed' ? 0n : 25n, sendCapacity: phase === 'none' ? 116n : 5n,
			});
		}
	});
	test('a debt in a disputed Account is named to the debtor, and never as money of the debtor', () => {
		const value = { ...delta(0n, -150n), leftCreditLimit: 200n };
		const token = (left: boolean) => {
			const derived = deriveDelta(value, left);
			return { tokenId: 1, delta: value, derived, signed: accountNetBalance(derived) };
		};
		const totals = (left: boolean, dispute: 'none' | 'active' | 'closed') => walletTokenTotals({
			accounts: [{ dispute, tokens: [token(left)] }], onchain: [], reserves: [], jurisdiction: 'Ethereum',
			debtTotals: { incoming: new Map(), outgoing: new Map() },
		});
		expect(totals(true, 'active')).toMatchObject([{ owedInDispute: 150n, inDispute: 0n }]);
		expect(totals(false, 'active')).toMatchObject([{ owedInDispute: 0n, inDispute: 150n }]);
		for (const phase of ['none', 'closed'] as const) expect(totals(true, phase)).toMatchObject([{ owedInDispute: 0n, inDispute: 0n }]);
	});
	test.each([
		[0n, 0n, 0n, 0n],
		[100n, 0n, 0n, 100n],
		[100n, 100n, 100n, 0n],
		[100n, 25n, 25n, 75n],
		[100n, -25n, -25n, 125n],
		[100n, 125n, 125n, -25n],
	] as const)('collateral %s, allocation %s preserves both owners', (collateral, allocation, left, right) => {
		const value = delta(collateral, allocation);
		expect(accountNetBalance(deriveDelta(value, true))).toBe(left);
		expect(accountNetBalance(deriveDelta(value, false))).toBe(right);
	});
	test('held capacity and unused credit do not change ownership', () => {
		const value = {
			...delta(100n, 25n),
			leftCreditLimit: 1_000n,
			rightCreditLimit: 2_000n,
			leftHold: 20n,
			rightHold: 30n,
		};
		expect(accountNetBalance(deriveDelta(value, true))).toBe(25n);
		expect(accountNetBalance(deriveDelta(value, false))).toBe(75n);
	});
	test('wide signed exposure remains exact on both sides', () => {
		const collateral = (1n << 256n) - 1n;
		const allocation = 1n << 300n;
		const value = delta(collateral, allocation);
		expect(accountNetBalance(deriveDelta(value, true))).toBe(allocation);
		expect(accountNetBalance(deriveDelta(value, false))).toBe(collateral - allocation);
	});
});


// Home counts the same savings as Unsecured (BalanceCard).
test('Desk and Manage count signed savings as unsecured and loan liabilities once on either side', () => {
  const doc = { lendingBalances: new Map([[1, 2_020_000n]]) };
  const usd = { net: 102, owed: 1, risk: 5 };
  const price = (id: number, amount: bigint) => getAssetValueUsd(amount, getTokenInfo(id));
  expect(walletPositionUsd({ usd, accounts: [{ doc, isLeft: false }] }, price)).toEqual({ net: 99.98, owed: 3.02, unsecured: 5 });
  expect(walletPositionUsd({ usd, accounts: [{ doc, isLeft: true }] }, price)).toEqual({ net: 104.02, owed: 1, unsecured: 7.02 });
});

test('the signed Account alone lists the savings and loans of this side, without the bank', () => {
  const claim = {
    tokenId: 1, principal: 5_000_000n, interestBps: 100, openedAt: 1_000,
    accruedAt: 1_000, accruedInterest: 0n, interestRemainder: 0n, termMs: 3_600_000, lateMs: 0,
  };
  const subcontracts = new Map<string, AccountSubcontract>([
    ['lend-term', { ...claim, kind: 'savings', creditorIsLeft: true }],
    ['lend-demand', { ...claim, kind: 'demand', creditorIsLeft: true }],
    ['loan', { ...claim, kind: 'loan', creditorIsLeft: false }],
    ['lend-other-asset', { ...claim, tokenId: 2, kind: 'savings', creditorIsLeft: true }],
    ['clause', { transformerAddress: addr('aa'), encodedBatch: '0x', allowances: [] }],
  ]);
  const listed = (isLeft: boolean) => signedLendingPositions({ isLeft, doc: { state: { subcontracts } } }, 1);
  expect(listed(true)).toEqual([
    { id: 'lend-term', saved: true, principal: 5_000_000n, endsAt: 3_601_000 },
    { id: 'lend-demand', saved: true, principal: 5_000_000n, endsAt: null },
    { id: 'loan', saved: false, principal: 5_000_000n, endsAt: 3_601_000 },
  ]);
  // The bank reads the same claims as its own debt and its own money, never as positions of a client.
  expect(listed(false)).toEqual([]);
});

test('overdue borrower repayment preserves the original claim and rejects a second payment', () => {
  const borrower = `0x${'20'.repeat(32)}`;
  const loan: LendingLoan = {
    loanId: 'loan-1111111111111111', requestId: 'borrow-1111111111111111', hubEntityId: `0x${'10'.repeat(32)}`,
    borrowerEntityId: borrower, tokenId: 1, principalAmount: 2_500n,
    accruedAt: 0, accruedInterest: 0n, interestRemainder: 0n, repaymentAmount: 2_525n, repaidAmount: 0n,
    interestBps: 100, termId: '1d', openedAt: 0, termMs: 86_400_000, lateMs: 0, dueAt: 86_400_000, status: 'defaulted',
  };
  expect(isLendingLoanRepayable(loan)).toBe(true);
  expect(buildLendingRepayTx(loan, borrower)).toEqual({
    type: 'lendingRepay', data: { hubEntityId: loan.hubEntityId, loanId: loan.loanId, tokenId: 1, amount: 2_525n },
  });
  expect(() => buildLendingRepayTx(loan, `0x${'30'.repeat(32)}`)).toThrow('Only the borrower');
  expect(buildLendingRepayTx(loan, borrower, 1_000n)).toMatchObject({ data: { amount: 1_000n } });
  const partial = { ...loan, principalAmount: 1_500n, accruedAt: 43_200_000, repaidAmount: 1_012n, interestRemainder: 432_000_000_000n };
  expect(buildLendingRepayTx(partial, borrower)).toMatchObject({ data: { amount: 1_508n } });
  expect(() => buildLendingRepayTx(loan, borrower, 0n)).toThrow('Nothing left to repay');
  const repaid = { ...loan, status: 'repaid', repaidAmount: 2_525n };
  expect(isLendingLoanRepayable(repaid)).toBe(false);
  expect(() => buildLendingRepayTx(repaid, borrower)).toThrow('no repayable claim');
});
