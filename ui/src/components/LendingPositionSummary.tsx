import { lendingLoanMaximumAmount } from '@xln/core/books/lend/state';
import { formatAmount, formatMoney } from '../runtime/format';
import { isLendingLoanRepayable, type LendingLoan, type LendingSavings } from '../runtime/financial/lending';
import { tokenCatalogMeta } from '../runtime/financial/swap-assets/metadata';
import type { TokenCatalogEntry } from '../runtime/token-meta';

const rate = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

const formatPositionAmount = (
  amount: bigint,
  tokenId: number,
  meta: ReturnType<typeof tokenCatalogMeta>,
  exact = false,
): string =>
  meta.verified
    ? `${exact ? formatAmount(amount, meta.decimals, meta.decimals) : formatMoney(amount, meta.decimals)} ${meta.symbol}`
    : `${amount.toString()} base units (Token #${tokenId})`;

export function LendingPositionSummary({ row, catalog }: {
  row: LendingLoan | LendingSavings; catalog: readonly TokenCatalogEntry[];
}) {
  // A displayed claim always owns its units, even while another asset is loading.
  const meta = tokenCatalogMeta(catalog, row.tokenId);
  if ('loanId' in row) {
    const loan = row;
    return (
      <span className="tx">
        <span className="t">{formatPositionAmount(loan.principalAmount, loan.tokenId, meta)}</span>
        <span className="s">
          {loan.termId} · {rate(loan.interestBps)} · {loan.status} · due {loan.dueAt ? new Date(loan.dueAt).toLocaleString() : '—'} · repaid{' '}
          {formatPositionAmount(loan.repaidAmount, loan.tokenId, meta)} of {formatPositionAmount(loan.repaymentAmount, loan.tokenId, meta)}
          {isLendingLoanRepayable(loan) && <> · Repay authorizes up to {formatPositionAmount(lendingLoanMaximumAmount(loan), loan.tokenId, meta, true)}; only the amount due at confirmation is debited.</>}
        </span>
      </span>
    );
  }
  const pool = row;
  return (
      <span className="tx">
        <span className="t">{formatPositionAmount(pool.principalAmount, pool.tokenId, meta)}</span>
        <span className="s">
          {pool.termId === 'demand' ? 'On demand' : pool.termId} · {rate(pool.interestBps)}{pool.termId === 'demand' ? ' per year' : ''} · {pool.status} · {formatPositionAmount(pool.closeAmount, pool.tokenId, meta)} claim
        </span>
      </span>
  );
}
