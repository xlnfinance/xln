import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { EntityTx } from '@xln/core/types/entity-tx';
import type { LendingRequest } from '@xln/core/types/finance/lending';
import { creditApprovalTx, loanApprovalTx } from '../runtime/financial/bank-approval';
import type { LendingState } from '../runtime/financial/lending';
import { BankAnswers, bankAnswerText, loanRequestText } from './BankAnswer';

const BANK = `0x${'11'.repeat(32)}`;
const BORROWER = `0x${'22'.repeat(32)}`;
const asked: LendingRequest = {
  requestId: 'credit-1111111111111111', borrowerEntityId: BORROWER, tokenId: 1, termId: 'credit',
  amount: 50_000_000n, createdAt: 1, status: 'open', reason: '',
};

test('an approved credit line covers the request, keeps a higher line and says when it is above the own limit', () => {
  const approve = (current: bigint, ownLimit: bigint | null, bankIsLeft: boolean): EntityTx => {
    const limits = bankIsLeft
      ? { leftCreditLimit: 900_000_000n, rightCreditLimit: current }
      : { leftCreditLimit: current, rightCreditLimit: 900_000_000n };
    return creditApprovalTx(BANK, asked, {
      state: { leftEntity: bankIsLeft ? BANK : BORROWER, deltas: new Map([[1, limits]]) },
      creditorPolicy: { tokens: [{ tokenId: 1, hardLimitMinor: ownLimit }] },
    } as unknown as Parameters<typeof creditApprovalTx>[2]);
  };
  const line = (amount: bigint): EntityTx => ({
    type: 'extendCredit', data: { counterpartyEntityId: BORROWER, tokenId: 1, amount },
  });
  for (const bankIsLeft of [true, false]) {
    expect(approve(0n, null, bankIsLeft)).toEqual(line(50_000_000n));
    expect(approve(0n, 50_000_000n, bankIsLeft)).toEqual(line(50_000_000n));
    expect(approve(80_000_000n, 1n, bankIsLeft)).toEqual(line(80_000_000n));
    expect(() => approve(0n, 49_999_999n, bankIsLeft)).toThrow('Nothing was approved.');
  }
});

test('an approved loan counts the loans that still run and keeps a larger approval that is still good', () => {
  const now = 1_000;
  const week = now + 7 * 86_400_000;
  const loan = { ...asked, requestId: 'borrow-1111111111111111', termId: '1d' as const, amount: 50n };
  const row = (termId: string, status: string, principalAmount: bigint) => ({ termId, status, principalAmount });
  const loans = [
    row('1d', 'active', 20n), row('1d', 'defaulted', 10n),
    row('1d', 'repaid', 500n), row('1d', 'disputed', 500n), row('1m', 'active', 500n),
  ];
  const earlier = { termId: '1d', maxPrincipal: 900n, expiresAt: week + 1, jNonce: 3 };
  const approve = (...facilities: object[]): EntityTx =>
    loanApprovalTx(loan, 7, { loans, facilities } as unknown as Parameters<typeof loanApprovalTx>[2], now);
  const grant = (maxPrincipal: bigint, expiresAt: number): EntityTx => ({
    type: 'lendingApprove',
    data: { borrowerEntityId: BORROWER, tokenId: 1, termId: '1d', maxPrincipal, expiresAt, expectedJNonce: 7 },
  });
  expect(approve()).toEqual(grant(80n, week));
  expect(approve(earlier)).toEqual(grant(900n, week + 1));
  // One that ended, or that a dispute retired, is no promise of the bank any more.
  expect(approve({ ...earlier, expiresAt: now })).toEqual(grant(80n, week));
  expect(approve({ ...earlier, jNonce: 2 ** 40 })).toEqual(grant(80n, week));
});

test('an approval that ended or a line that is lower now is not shown as money that waits', () => {
  const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'Dollar', decimals: asTokenDecimals(6) }];
  const text = (request: LendingRequest, stands: boolean): string => renderToStaticMarkup(
    <BankAnswers requests={[request]} kind={request.termId === 'credit' ? 'credit' : 'loan'} bank="H1" catalog={catalog} stands={() => stands} />,
  );
  const credit = { ...asked, status: 'approved' as const };
  const loan = { ...credit, requestId: 'borrow-1111111111111111', termId: '1d' as const };
  expect(text(credit, true)).toContain('H1 approved a credit line of 50 USDC.<');
  expect(text(credit, false)).toContain('but your line is lower now');
  expect(text(loan, true)).toContain('Ask for the loan again to receive it.');
  expect(text(loan, false)).toContain('but that approval has ended. You owe nothing for it.');
});

test('a request that the bank keeps has one answer in the window and on the page', () => {
  const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'Dollar', decimals: asTokenDecimals(6) }];
  const loan = { ...asked, requestId: 'borrow-2222222222222222', termId: '1d' as const, amount: 2_000_000n };
  const sent = { id: loan.requestId, expiresAt: Date.now() + 60_000 };
  const words = (request: LendingRequest): string => bankAnswerText(request, 'H1', catalog, true);
  // The core calls every request without a payout "not-funded", also one that a person at the bank still reads.
  const state = (requests: LendingRequest[]) =>
    ({ requestId: sent.id, requestStatus: 'not-funded', requests }) as unknown as LendingState;
  const open = loanRequestText(state([loan]), sent, true, words);
  expect(open).toBe('You asked H1 for a loan of 2 USDC for 1 day. A person at the bank decides. Until then nothing changes and you owe nothing.');
  const refused = loanRequestText(state([{ ...loan, status: 'refused', reason: 'Save with us first.' }]), sent, true, words);
  expect(refused).toContain('H1 refused a loan of 2 USDC for 1 day. Reason: Save with us first.');
  // An older request of the same person says nothing about this one.
  expect(loanRequestText(state([{ ...loan, requestId: 'borrow-3333333333333333' }]), sent, true, words)).toContain('No loan was funded');
});
