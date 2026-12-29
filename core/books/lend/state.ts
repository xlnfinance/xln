import { ethers } from 'ethers';

import type { AccountLendingCovenant, AccountReplica, AccountState } from '../../types/account';
import type { EntityState } from '../../entity/types';
import type { LendingBankTerms, LendingFacility, LendingLoan, LendingPrincipalTotals, LendingRequest, LendingSavings, LendingState, LendingTermId } from '../../types/finance/lending';
import { lendingMaximumAmount, lendingExitAmount, assertLendingCovenant, LENDING_YEAR_MS, type LendingClock } from '../../protocol/dispute/lending-covenant';
import { deriveDelta } from '../../account/utils';
import { compareStableText } from '../../protocol/serialization';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';

export const LENDING_TERM_MS: Record<LendingTermId, number> = {
  demand: LENDING_YEAR_MS,
  '1h': 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '1m': 30 * 24 * 60 * 60 * 1000,
};

export const normalizeLendingTerm = (value: unknown): LendingTermId => {
  if (value === '1h' || value === '1d' || value === '1m' || value === 'demand') return value;
  throw rejectFailure('LENDING_INVALID_TERM', `LENDING_INVALID_TERM: ${String(value)}`);
};

export const normalizeInterestBps = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw rejectFailure('LENDING_INVALID_INTEREST_BPS', `LENDING_INVALID_INTEREST_BPS: ${String(value)}`);
  }
  return value;
};

export const computeLendingInterest = (principal: bigint, interestBps: number): bigint => {
  const validatedBps = normalizeInterestBps(interestBps);
  if (principal <= 0n || validatedBps === 0) return 0n;
  return principal * BigInt(validatedBps) / 10_000n;
};

/** Savings are bank liabilities, independent of any borrower or collection. */
const lendingPositionMatured = (position: LendingSavings, timestamp: number): boolean =>
  timestamp >= position.createdAt + position.termMs;

/** Demand servicing reads the Account-owned checkpoint; no second accrual state. */
export const demandSavingsClaim = (position: LendingSavings, account: AccountState | undefined): AccountLendingCovenant => {
  if (!account) throw new Error('LENDING_DEMAND_ACCOUNT_MISSING');
  const claim = account.subcontracts?.get(position.positionId);
  assertLendingCovenant(claim);
  if (claim.kind !== 'demand' || claim.tokenId !== position.tokenId || claim.principal !== position.principalAmount ||
    claim.creditorIsLeft !== (account.leftEntity === position.lenderEntityId)) throw new Error('LENDING_DEMAND_CLAIM_BINDING');
  return claim;
};

export const lendingPositionCloseAmount = (position: LendingSavings, timestamp: number, account?: AccountState): bigint => {
  if (position.status === 'closed' || position.status === 'disputed') return 0n;
  if (position.termId === 'demand') return lendingExitAmount(demandSavingsClaim(position, account), timestamp);
  const quoteAt = position.status === 'queued' ? position.updatedAt : timestamp;
  return position.principalAmount + (lendingPositionMatured(position, quoteAt)
    ? computeLendingInterest(position.principalAmount, position.interestBps) : 0n);
};

export const lendingLoanClock = (loan: Pick<LendingLoan, 'principalAmount' | Exclude<keyof LendingClock, 'principal'>>): LendingClock => ({
  principal: loan.principalAmount, interestBps: loan.interestBps, openedAt: loan.openedAt, termMs: loan.termMs, lateMs: loan.lateMs,
  accruedAt: loan.accruedAt, accruedInterest: loan.accruedInterest, interestRemainder: loan.interestRemainder,
});
export const lendingLoanRepaymentAmount = (loan: Parameters<typeof lendingLoanClock>[0], timestamp: number): bigint =>
  lendingExitAmount(lendingLoanClock(loan), timestamp);
export const lendingLoanMaximumAmount = (loan: Parameters<typeof lendingLoanClock>[0]): bigint => lendingMaximumAmount(lendingLoanClock(loan));

const lendingHash = (parts: readonly unknown[]): string =>
  ethers.keccak256(ethers.toUtf8Bytes(parts.map(part => String(part)).join('|'))).toLowerCase();

export const buildLendingLoanId = (input: {
  hubEntityId: string;
  borrowerEntityId: string;
  tokenId: number;
  amount: bigint;
  termId: LendingTermId;
  openedAt: number;
  requestId?: string;
}): string => `loan-${lendingHash([
  'loan',
  input.hubEntityId.toLowerCase(),
  input.borrowerEntityId.toLowerCase(),
  input.tokenId,
  input.amount.toString(),
  input.termId,
  input.openedAt,
  input.requestId ?? '',
]).slice(2, 18)}`;

export const ensureLendingState = (state: EntityState): LendingState => {
  if (!state.lending) {
    state.lending = { savings: new Map(), loans: new Map() };
  }
  if (!(state.lending.savings instanceof Map) || !(state.lending.loans instanceof Map)) {
    throw new Error('LENDING_BOOK_MAP_INVALID');
  }
  return state.lending;
};

export const getAccountOutCapacity = (
  account: AccountState,
  entityId: string,
  tokenId: number,
): bigint => {
  const delta = account.deltas.get(tokenId);
  if (!delta) return 0n;
  const normalized = String(entityId || '').toLowerCase();
  const left = String(account.leftEntity || '').toLowerCase();
  const right = String(account.rightEntity || '').toLowerCase();
  if (normalized !== left && normalized !== right) return 0n;
  return deriveDelta(delta, normalized === left).outCapacity;
};

/** Totals are bank-wide, even when the visible positions are filtered by customer. */
const principalTotals = (book: LendingState, tokenId?: number): LendingPrincipalTotals<string>[] => {
  const sums = new Map<number, { savings: bigint; loans: bigint; active: bigint }>();
  const bucket = (id: number) => {
    const known = sums.get(id);
    if (known) return known;
    const amount = { savings: 0n, loans: 0n, active: 0n };
    sums.set(id, amount);
    return amount;
  };
  // A filtered wallet must see three explicit zeros even before the first position in that asset.
  if (tokenId !== undefined) bucket(tokenId);
  for (const position of book.savings.values()) {
    if (tokenId !== undefined && position.tokenId !== tokenId) continue;
    const sum = bucket(position.tokenId);
    if (position.status === 'open' || position.status === 'queued') sum.savings += position.principalAmount;
  }
  for (const loan of book.loans.values()) {
    if (tokenId !== undefined && loan.tokenId !== tokenId) continue;
    const sum = bucket(loan.tokenId);
    if (loan.status !== 'repaid' && loan.status !== 'disputed') sum.loans += loan.principalAmount;
    if (loan.status === 'opening' || loan.status === 'active') sum.active += loan.principalAmount;
  }
  return [...sums].sort(([left], [right]) => left - right).map(([id, amount]) => ({
    tokenId: id,
    savingsPrincipalAmount: String(amount.savings),
    loanPrincipalAmount: String(amount.loans),
    activePrincipalAmount: String(amount.active),
  }));
};

export const summarizeLendingState = (
  state: EntityState,
  filter?: { userEntityId?: string; tokenId?: number; requestId?: string },
): {
  savings: Array<LendingSavings & { closeAmount: bigint; matured: boolean; rateExpiresAt: number | null }> ;
  loans: LendingLoan[];
  terms: LendingBankTerms[];
  facilities: LendingFacility[];
  /** Absent when nobody asked, like the bank's own state. */
  requests?: LendingRequest[];
  requestStatus: LendingLoan['status'] | 'unseen' | 'not-funded' | null;
  totalsByToken: LendingPrincipalTotals<string>[];
} => {
  const lending: LendingState = state.lending ?? { savings: new Map(), loans: new Map() };
  const userEntityId = String(filter?.userEntityId || '').toLowerCase();
  const tokenId = filter?.tokenId;
  const ofToken = (value: { tokenId: number }): boolean => tokenId === undefined || value.tokenId === tokenId;
  // The Account receipt and bank allocation commit in the same Entity frame.
  // Read their current state; no second durable receipt or Account-history scan.
  const normalizedRequestId = filter?.requestId?.toLowerCase();
  const requestedLoan = normalizedRequestId ? [...lending.loans.values()].find(loan =>
    loan.requestId.toLowerCase() === normalizedRequestId && loan.borrowerEntityId === userEntityId) : undefined;
  const requestStatus = !normalizedRequestId ? null : requestedLoan?.status ??
    (state.accounts.get(userEntityId)?.state.lendingIntents?.get(`borrow:${normalizedRequestId}`) === 'borrow' ? 'not-funded' : 'unseen');
  // Match the time used to schedule payouts and renewals for this Account.
  const quoteTime = (account: AccountReplica | undefined): number =>
    Math.max(state.timestamp, account?.currentFrame?.timestamp ?? 0);
  const savings = Array.from(lending.savings.values())
    .filter(ofToken)
    .filter(position => !userEntityId || position.lenderEntityId.toLowerCase() === userEntityId)
    .toSorted((left, right) => right.updatedAt - left.updatedAt || compareStableText(left.positionId, right.positionId))
    .map(position => {
      const account = state.accounts.get(position.lenderEntityId);
      const now = quoteTime(account);
      const claim = position.termId === 'demand' && (position.status === 'open' || position.status === 'queued')
        ? demandSavingsClaim(position, account?.state) : undefined;
      return { ...position, interestBps: claim?.interestBps ?? position.interestBps,
        closeAmount: lendingPositionCloseAmount(position, now, account?.state),
        matured: position.termId !== 'demand' && lendingPositionMatured(position, now),
        rateExpiresAt: claim ? claim.openedAt + claim.termMs : null };
    });
  const loans = Array.from(lending.loans.values())
    .filter(ofToken)
    .filter(loan => !userEntityId || loan.borrowerEntityId.toLowerCase() === userEntityId)
    .toSorted((left, right) => right.updatedAt - left.updatedAt || compareStableText(left.loanId, right.loanId))
    .map(loan => {
      if (loan.status !== 'active' && loan.status !== 'defaulted') return loan;
      const now = quoteTime(state.accounts.get(loan.borrowerEntityId));
      return { ...loan, repaymentAmount: loan.repaidAmount + lendingLoanRepaymentAmount(loan, now) };
    });
  const requests = [...lending.requests?.values() ?? []]
    .filter(value => value.borrowerEntityId === userEntityId && ofToken(value))
    .sort((left, right) =>
      left.createdAt - right.createdAt
      || compareStableText(left.requestId, right.requestId)
      || compareStableText(left.borrowerEntityId, right.borrowerEntityId),
    );
  const terms = [...lending.terms?.values() ?? []]
    .filter(ofToken)
    .sort((left, right) =>
      (left.chainId - right.chainId)
      || compareStableText(left.depositoryAddress, right.depositoryAddress)
      || (left.tokenId - right.tokenId)
      || compareStableText(left.termId, right.termId),
    );
  const facilities = [...lending.facilities?.values() ?? []]
    .filter(value => value.borrowerEntityId === userEntityId && ofToken(value))
    .sort((left, right) =>
      compareStableText(left.borrowerEntityId, right.borrowerEntityId)
      || (left.tokenId - right.tokenId)
      || compareStableText(left.termId, right.termId),
    );
  return {
    requestStatus,
    savings,
    loans,
    terms,
    facilities,
    ...(requests.length === 0 ? {} : { requests }),
    totalsByToken: principalTotals(lending, tokenId),
  };
};
