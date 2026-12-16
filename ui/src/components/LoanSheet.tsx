import { LENDING_TERM_MS, lendingLoanRepaymentAmount } from '@xln/core/books/lend/state';
import type { ReactNode } from 'react';
import type { LendingBankTerms } from '@xln/core/types/finance/lending';
import { formatAmount } from '../runtime/format';
import { percentOf, type LendingLoan } from '../runtime/financial/lending';
import type { TokenMeta } from '../runtime/token-meta';
import { CopyId } from './CopyId';
import { Sheet } from './Sheet';

export type LoanTerms = {
  principal: bigint;
  /** At the bank's published rate, repaid on the due date. */
  coupon: bigint;
  repayment: bigint;
  /** The most this signature can ever cost: the accepted rate plus the late period. */
  maximum: bigint;
  bank: LendingBankTerms;
};

type Row = [label: string, value: ReactNode, testId?: string];

const Rows = ({ rows }: { rows: Row[] }) => rows.map(([label, value, testId]) => (
  <div className="kv" key={label} {...(testId ? { 'data-testid': testId } : {})}><span className="k">{label}</span><span className="v num">{value}</span></div>
));

const exact = (amount: bigint, meta: TokenMeta): string => `${formatAmount(amount, meta.decimals, meta.decimals)} ${meta.symbol}`;

/** What a loan costs, shown before anything is signed. */
export function LoanReview({ terms, meta, notice, busy, onConfirm, onClose }: {
  terms: LoanTerms; meta: TokenMeta; notice: string; busy: boolean; onConfirm: () => void; onClose: () => void;
}) {
  const { termId, loanInterestBps, loanLateMs } = terms.bank;
  return (
    <Sheet title="Review loan" testId="loan-review" onClose={onClose}>
      <Rows rows={[
        ['You borrow', exact(terms.principal, meta)],
        [`Interest · ${percentOf(loanInterestBps)} for the term`, exact(terms.coupon, meta)],
        ['Total to repay', <b key="total">{exact(terms.repayment, meta)}</b>, 'loan-total'],
        ['Due', `about ${new Date(Date.now() + LENDING_TERM_MS[termId]).toLocaleString()}`, 'loan-due'],
        ['Never more than', exact(terms.maximum, meta), 'loan-maximum'],
      ]} />
      <p className="note">
        Repay earlier and you pay interest only for the time used.
        {loanLateMs > 0 ? ` After the due date interest continues for at most ${loanLateMs / 3_600_000} more hours.` : ' No interest is added after the due date.'}
      </p>
      <button type="button" className="btn primary" disabled={busy} onClick={onConfirm} data-testid="loan-confirm">
        {busy ? 'Asking the bank…' : `Borrow ${exact(terms.principal, meta)}`}
      </button>
      {notice && <p className="note" role="status">{notice}</p>}
    </Sheet>
  );
}

/** The loan as the bank recorded it; until then, the state of the request. */
export function LoanReceipt({ loan, meta, hubLabel, status, onClose }: {
  loan: LendingLoan | undefined; meta: TokenMeta; hubLabel: string; status: string; onClose: () => void;
}) {
  return (
    <Sheet title="Loan" testId="loan-receipt" onClose={onClose}>
      {loan ? <Rows rows={[
        ['Borrowed', exact(loan.principalAmount, meta)],
        ['Total to repay', <b key="total">{exact(lendingLoanRepaymentAmount(loan, loan.dueAt), meta)}</b>, 'loan-total'],
        ['Due', new Date(loan.dueAt).toLocaleString(), 'loan-due'],
        ['Interest', `${percentOf(loan.interestBps)} for the term`],
        ['Paid into', `Your balance with ${hubLabel}`],
        ['Loan ID', <CopyId key="id" value={loan.loanId} label="Loan ID" />],
      ]} /> : null}
      <p className="note" role="status">{status}</p>
      <button type="button" className="btn primary" onClick={onClose} data-testid="loan-done">Done</button>
    </Sheet>
  );
}
