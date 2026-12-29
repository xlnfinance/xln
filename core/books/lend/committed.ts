import type { AccountFrame, AccountReplica, AccountTx } from '../../types/account';
import type { EntityState } from '../../entity/types';
import { addMessage } from '../../entity/frame-events';
import { requireBoundaryInteger } from '../../protocol/boundary-validation';
import { approvedLendingDraw } from './policy';
import { lendingRequestKey, putDeclinedLoanRequest } from './requests';
import type { LendingState } from '../../types/finance/lending';
import {
  buildLendingLoanId,
  computeLendingInterest,
  lendingLoanRepaymentAmount,
  lendingLoanClock,
  ensureLendingState,
  LENDING_TERM_MS,
} from './state';
import type { AccountTxTarget } from '../../entity/tx/handlers/account/orderbook/queue';
import { settleLendingPayment } from '../../protocol/dispute/lending-covenant';
import {
  applyLendingClosePayout,
  applyLendingCloseRequest,
} from './lifecycle';

export type LendingFollowupContext = {
  state: EntityState;
  account: AccountReplica;
  lending: LendingState;
  hubEntityId: string;
  counterpartyId: string;
  proposer: string;
  now: number;
  accountTimestamp: number;
  accountTxs: AccountTxTarget[];
};

function applyLendingFund(
  context: LendingFollowupContext,
  tx: Extract<AccountTx, { type: 'lending_fund' }>,
): void {
  const { lending, hubEntityId, counterpartyId, proposer, now } = context;
  if (
    proposer !== tx.data.lenderEntityId ||
    proposer !== counterpartyId
  ) {
    throw new Error(`LENDING_FUND_PROPOSER_MISMATCH:${tx.data.positionId}`);
  }
  if (lending.savings.has(tx.data.positionId)) {
    throw new Error(`LENDING_POSITION_ALREADY_EXISTS:${tx.data.positionId}`);
  }
  lending.savings.set(tx.data.positionId, {
    positionId: tx.data.positionId,
    hubEntityId,
    lenderEntityId: proposer,
    tokenId: tx.data.tokenId,
    principalAmount: tx.data.amount,
    interestBps: tx.data.interestBps,
    termId: tx.data.termId,
    termMs: LENDING_TERM_MS[tx.data.termId],
    createdAt: context.accountTimestamp,
    updatedAt: now,
    status: 'open',
  });
}

function applyLendingBorrow(
  context: LendingFollowupContext,
  tx: Extract<AccountTx, { type: 'lending_borrow_request' }>,
): { status: 'opening' } | { status: 'declined'; reason: string } {
  const { lending, hubEntityId, counterpartyId, proposer, now, accountTxs } = context;
  if (
    proposer !== tx.data.borrowerEntityId ||
    proposer !== counterpartyId
  ) {
    throw new Error(`LENDING_BORROW_PROPOSER_MISMATCH:${tx.data.requestId}`);
  }
  if (now >= tx.data.expiresAt) return { status: 'declined', reason: 'borrower authorization expired' };
  const authorized = approvedLendingDraw(context.state, context.account, proposer, tx.data, now);
  if (!authorized.ok) return { status: 'declined', reason: authorized.reason };
  // The bank's signed facility authorizes its own credit exposure. Depositors
  // are creditors of the bank, never counterparties or funding slots of a draw.
  // Actual disbursement still passes the canonical Account payment/risk checks.
  const loanId = buildLendingLoanId({
    hubEntityId,
    borrowerEntityId: proposer,
    tokenId: tx.data.tokenId,
    amount: tx.data.amount,
    termId: tx.data.termId,
    openedAt: now,
    requestId: tx.data.requestId,
  });
  if (lending.loans.has(loanId)) {
    throw new Error(`LENDING_LOAN_ALREADY_EXISTS:${loanId}`);
  }
  // A funded loan answers whatever this borrower asked before.
  lending.requests?.delete(lendingRequestKey(proposer, tx.data.tokenId, tx.data.termId));
  const interestAmount = computeLendingInterest(tx.data.amount, authorized.interestBps);
  lending.loans.set(loanId, {
    requestId: tx.data.requestId,
    loanId,
    hubEntityId,
    borrowerEntityId: proposer,
    tokenId: tx.data.tokenId,
    principalAmount: tx.data.amount,
    accruedAt: now, accruedInterest: 0n, interestRemainder: 0n,
    repaymentAmount: tx.data.amount + interestAmount,
    repaidAmount: 0n,
    interestBps: authorized.interestBps,
    termId: tx.data.termId,
    termMs: LENDING_TERM_MS[tx.data.termId],
    openedAt: now,
    lateMs: authorized.lateMs,
    dueAt: now + LENDING_TERM_MS[tx.data.termId],
    updatedAt: now,
    status: 'opening',
    approval: { ...authorized.approval },
  });
  accountTxs.push({ accountId: proposer, tx: { type: 'lending_disburse', data: {
    loanId, requestId: tx.data.requestId, maxInterestBps: tx.data.maxInterestBps, maxLateMs: tx.data.maxLateMs, lateMs: authorized.lateMs, expiresAt: tx.data.expiresAt,
    hubEntityId, borrowerEntityId: proposer, tokenId: tx.data.tokenId, amount: tx.data.amount,
    termId: tx.data.termId, interestBps: authorized.interestBps,
  } } });
  return { status: 'opening' };
}

function applyLendingDisburse(
  context: LendingFollowupContext,
  tx: Extract<AccountTx, { type: 'lending_disburse' }>,
): void {
  const { lending, hubEntityId, proposer, now } = context;
  if (proposer !== hubEntityId) throw new Error(`LENDING_DISBURSE_PROPOSER_MISMATCH:${tx.data.loanId}`);
  const loan = lending.loans.get(tx.data.loanId);
  if (!loan || loan.status !== 'opening') throw new Error(`LENDING_DISBURSE_LOAN_NOT_OPENING:${tx.data.loanId}`);
  if (loan.borrowerEntityId !== tx.data.borrowerEntityId || loan.tokenId !== tx.data.tokenId || loan.principalAmount !== tx.data.amount || loan.termId !== tx.data.termId || loan.interestBps !== tx.data.interestBps || loan.lateMs !== tx.data.lateMs) {
    throw new Error(`LENDING_DISBURSE_MISMATCH:${loan.loanId}`);
  }
  loan.status = 'active';
  // ACK + repayment can commit in one input and delete the latest claim.
  // Funding terms and its own signed frame clock remain authoritative.
  loan.openedAt = context.accountTimestamp;
  loan.accruedAt = context.accountTimestamp;
  loan.dueAt = context.accountTimestamp + LENDING_TERM_MS[tx.data.termId];
  loan.updatedAt = now;
}

function applyLendingRepay(
  context: LendingFollowupContext,
  tx: Extract<AccountTx, { type: 'lending_repay' }>,
): void {
  const { lending, counterpartyId, proposer } = context;
  if (
    proposer !== tx.data.borrowerEntityId ||
    proposer !== counterpartyId
  ) {
    throw new Error(`LENDING_REPAY_PROPOSER_MISMATCH:${tx.data.loanId}`);
  }
  const loan = lending.loans.get(tx.data.loanId);
  if (!loan || (loan.status !== 'active' && loan.status !== 'defaulted')) {
    throw new Error(`LENDING_REPAY_LOAN_NOT_REPAYABLE:${tx.data.loanId}`);
  }
  if (
    loan.borrowerEntityId !== proposer ||
    loan.tokenId !== tx.data.tokenId
  ) {
    throw new Error(`LENDING_REPAYMENT_MISMATCH:${tx.data.loanId}`);
  }
  // The bilateral repayment already moved principal plus interest. Its commit
  // settles the book; no second payment or credit-limit rewrite is needed.
  const paid = settleLendingPayment(lendingLoanClock(loan), tx.data.amount, context.accountTimestamp);
  loan.principalAmount = paid.clock.principal;
  loan.accruedAt = paid.clock.accruedAt;
  loan.accruedInterest = paid.clock.accruedInterest;
  loan.interestRemainder = paid.clock.interestRemainder;
  loan.repaidAmount += paid.amount;
  loan.repaymentAmount = loan.repaidAmount + lendingLoanRepaymentAmount(loan, context.accountTimestamp);
  if (loan.principalAmount === 0n) loan.status = 'repaid';
  // Use the bilaterally signed Account frame timestamp rather than hub wall-clock
  // observation time so delayed commits never poison borrower history (A05-02).
  loan.updatedAt = context.accountTimestamp;
}

export function applyCommittedLendingFollowup(
  state: EntityState,
  counterpartyIdRaw: string,
  tx: AccountTx,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  accountTxs: AccountTxTarget[],
): void {
  const hubEntityId = state.entityId;
  if (state.profile?.isHub !== true) return;
  if (!('hubEntityId' in tx.data) || tx.data.hubEntityId !== hubEntityId) {
    return;
  }
  const counterpartyId = counterpartyIdRaw.toLowerCase();
  const account = state.accounts.get(counterpartyId);
  if (!account) throw new Error(`LENDING_ACCOUNT_MISSING:${counterpartyIdRaw}`);
  const accountTimestamp = requireBoundaryInteger(frame.timestamp, 'LENDING_FRAME_CLOCK_INVALID', 0);
  const entityTimestamp = requireBoundaryInteger(state.timestamp, 'LENDING_ENTITY_CLOCK_INVALID', 0);
  const context: LendingFollowupContext = {
    state,
    account,
    lending: ensureLendingState(state),
    hubEntityId,
    counterpartyId,
    proposer: proposerIsLeft ? account.state.leftEntity : account.state.rightEntity,
    now: Math.max(accountTimestamp, entityTimestamp),
    accountTimestamp,
    accountTxs,
  };
  if (tx.type === 'lending_fund') return applyLendingFund(context, tx);
  if (tx.type === 'lending_rate') {
    const position = context.lending.savings.get(tx.data.positionId);
    if (context.proposer !== hubEntityId || !position || position.status !== 'open' || position.termId !== 'demand' ||
      position.lenderEntityId !== tx.data.lenderEntityId || position.tokenId !== tx.data.tokenId) throw new Error('LENDING_RATE_BOOK_BINDING');
    position.interestBps = tx.data.interestBps;
    position.updatedAt = context.accountTimestamp;
    return;
  }
  if (tx.type === 'lending_borrow_request') {
    const result = applyLendingBorrow(context, tx);
    if (result.status === 'declined') {
      putDeclinedLoanRequest(context.lending, tx.data, context.now, result.reason);
      addMessage(state, `Lending request ${tx.data.requestId} declined: ${result.reason}`);
    }
    return;
  }
  if (tx.type === 'lending_disburse') return applyLendingDisburse(context, tx);
  if (tx.type === 'lending_repay') return applyLendingRepay(context, tx);
  if (tx.type === 'lending_close_request') {
    return applyLendingCloseRequest(context, tx);
  }
  if (tx.type === 'lending_close_payout') applyLendingClosePayout(context, tx);
}
