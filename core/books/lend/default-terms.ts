import type { AccountStateDomain } from '../../types/account';
import type { EntityTx } from '../../types/entity-tx';
import type { LendingTermId } from '../../types/finance/lending';
import { LENDING_YEAR_MS } from '../../protocol/dispute/lending-covenant';
import { LENDING_TERM_MS } from './state';

type DefaultRates = Readonly<{ savingsInterestBps: number; loanInterestBps: number }>;

const MAX_TOKEN_ID = 0xffff;

const formatSafeValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

const DEFAULT_BANK_RATES: Readonly<Record<LendingTermId, DefaultRates>> = {
  demand: { savingsInterestBps: 300, loanInterestBps: 0 },
  '1h': { savingsInterestBps: 0, loanInterestBps: 1 },
  '1d': { savingsInterestBps: 1, loanInterestBps: 2 },
  '1m': { savingsInterestBps: 30, loanInterestBps: 60 },
};
const DEFAULT_TERM_IDS: readonly LendingTermId[] = ['demand', '1h', '1d', '1m'];

export const buildDefaultBankTermsTxs = (
  domain: AccountStateDomain,
  tokenIds: readonly number[],
  now: number,
): EntityTx[] => {
  if (
    typeof now !== 'number' ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !Number.isSafeInteger(now + LENDING_YEAR_MS)
  ) {
    throw new Error(`DEFAULT_BANK_TERMS_CLOCK_INVALID:${formatSafeValue(now)}`);
  }
  if (!Array.isArray(tokenIds)) {
    throw new Error('DEFAULT_BANK_TERMS_TOKEN_IDS_INVALID');
  }
  for (const tokenId of tokenIds) {
    if (typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId < 0 || tokenId > MAX_TOKEN_ID) {
      throw new Error(`DEFAULT_BANK_TERMS_TOKEN_ID_INVALID:${formatSafeValue(tokenId)}`);
    }
  }
  const expiresAt = now + LENDING_YEAR_MS;
  return tokenIds.flatMap(tokenId => DEFAULT_TERM_IDS.map((termId): EntityTx => ({
    type: 'lendingSetTerms',
    data: {
      chainId: domain.chainId,
      depositoryAddress: domain.depositoryAddress,
      tokenId,
      termId,
      ...DEFAULT_BANK_RATES[termId],
      loanLateMs: termId === 'demand' ? 0 : LENDING_TERM_MS[termId],
      expiresAt,
    },
  })));
};
