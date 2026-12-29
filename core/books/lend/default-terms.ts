import type { AccountStateDomain } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import type { LendingTermId } from '../../types/finance/lending';
import { LENDING_YEAR_MS } from '../../protocol/dispute/lending-covenant';
import { requireBoundaryInteger } from '../../protocol/boundary-validation';
import { LENDING_TERM_MS } from './state';

type DefaultRates = Readonly<{ savingsInterestBps: number; loanInterestBps: number }>;

/**
 * Default bank rates, in basis points per term (demand: per year). Roughly
 * 3-4% a year paid on savings and 7-9% charged on loans; a fixed term uses the
 * smallest whole basis point that keeps a loan non-free. Demand is savings-only.
 */
const DEFAULT_BANK_RATES: Readonly<Record<LendingTermId, DefaultRates>> = {
  demand: { savingsInterestBps: 300, loanInterestBps: 0 },
  '1h': { savingsInterestBps: 0, loanInterestBps: 1 },
  '1d': { savingsInterestBps: 1, loanInterestBps: 2 },
  '1m': { savingsInterestBps: 30, loanInterestBps: 60 },
};
const DEFAULT_TERM_IDS: readonly LendingTermId[] = ['demand', '1h', '1d', '1m'];
/** Nobody publishes the default offer a second time, so it stands until the bank changes or withdraws it. */
const DEFAULT_OFFER_MS = 100 * LENDING_YEAR_MS;

/**
 * The `lendingSetTerms` commands a hub publishes once at bootstrap through its
 * own authenticated Entity governance. Terms carry rates only, never amounts;
 * borrowing still requires a separate per-borrower `lendingApprove`.
 * Each offer is dated a hundred years from `now` (the Runtime clock).
 */
export const buildDefaultBankTermsTxs = (
  domain: AccountStateDomain,
  tokenIds: readonly number[],
  now: number,
): EntityTx[] => {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error(`DEFAULT_BANK_TERMS_CLOCK_INVALID:${now}`);
  const expiresAt = requireBoundaryInteger(now + DEFAULT_OFFER_MS, 'DEFAULT_BANK_TERMS_CLOCK_OVERFLOW');
  const uniqueTokenIds: number[] = [];
  const seenTokens = new Set<number>();
  for (const tokenId of tokenIds) {
    const valid = requireBoundaryInteger(tokenId, 'DEFAULT_BANK_TERMS_TOKEN_INVALID', 1);
    if (seenTokens.has(valid)) continue;
    seenTokens.add(valid);
    uniqueTokenIds.push(valid);
  }
  return uniqueTokenIds.flatMap(tokenId => DEFAULT_TERM_IDS.map((termId): EntityTx => {
    const loanLateMs = termId === 'demand' ? 0 : LENDING_TERM_MS[termId];
    requireBoundaryInteger(expiresAt + LENDING_TERM_MS[termId] + loanLateMs, 'DEFAULT_BANK_TERMS_CLOCK_OVERFLOW');
    return {
      type: 'lendingSetTerms',
      data: {
        chainId: domain.chainId,
        depositoryAddress: domain.depositoryAddress,
        tokenId,
        termId,
        ...DEFAULT_BANK_RATES[termId],
        loanLateMs,
        expiresAt,
      },
    };
  }));
};
