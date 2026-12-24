import type { AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import type { AccountState } from '@xln/core/node/api/public/runtime-module';
import type { EntityTx } from '@xln/core/types/entity-tx';
import type { LendingRequest } from '@xln/core/types/finance/lending';
import type { LendingState } from './lending';

export const APPROVAL_DAYS = 7;

type LoanRequest = LendingRequest & { readonly termId: Exclude<LendingRequest['termId'], 'credit'> };

/**
 * The smallest credit line that covers the request. It never lowers what the bank
 * granted this borrower before, because a new grant replaces the old one.
 */
export function creditApprovalTx(
  bankId: string,
  { borrowerEntityId, tokenId, amount }: LendingRequest,
  account: { state: Pick<AccountState, 'leftEntity' | 'deltas'>; creditorPolicy?: AccountCreditorEvaluation },
): EntityTx {
  const delta = account.state.deltas.get(tokenId);
  const isLeft = account.state.leftEntity.toLowerCase() === bankId.toLowerCase();
  const current = (isLeft ? delta?.rightCreditLimit : delta?.leftCreditLimit) ?? 0n;
  // The bank's own Runtime refuses a line above this limit without an answer, so the person is told here.
  const ownLimit = account.creditorPolicy?.tokens.find(row => row.tokenId === tokenId)?.hardLimitMinor ?? null;
  if (ownLimit !== null && amount > ownLimit && amount > current) {
    throw new Error('This is more than the limit you set for this borrower and asset. Nothing was approved. Raise that limit on the account of the borrower, or refuse.');
  }
  return {
    type: 'extendCredit',
    data: { counterpartyEntityId: borrowerEntityId, tokenId, amount: amount > current ? amount : current },
  };
}

/** The smallest approval that covers the requested loan. It never lowers one that is still good. */
export function loanApprovalTx(
  { borrowerEntityId, tokenId, termId, amount }: LoanRequest,
  jNonce: number,
  lending: Pick<LendingState, 'loans' | 'facilities'>,
  now: number,
): EntityTx {
  // The approval caps all unpaid loans of this term together, so the running ones count.
  const covering = lending.loans
    .filter(loan => loan.termId === termId && loan.status !== 'repaid' && loan.status !== 'disputed')
    .reduce((sum, loan) => sum + loan.principalAmount, amount);
  const live = lending.facilities.find(facility => facility.termId === termId && facility.expiresAt > now
    && BigInt(facility.jNonce) >> 40n === BigInt(jNonce) >> 40n);
  return {
    type: 'lendingApprove',
    data: {
      borrowerEntityId,
      tokenId,
      termId,
      maxPrincipal: live && live.maxPrincipal > covering ? live.maxPrincipal : covering,
      expiresAt: Math.max(live?.expiresAt ?? 0, now + APPROVAL_DAYS * 86_400_000),
      expectedJNonce: jNonce,
    },
  };
}
