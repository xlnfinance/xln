export type LendingTermId = '1h' | '1d' | '1m' | 'demand';

/** One Depository token per row. Amounts are decimal strings over HTTP and exact integers in the wallet. */
export type LendingPrincipalTotals<Amount extends string | bigint> = Readonly<{
  tokenId: number;
  savingsPrincipalAmount: Amount;
  loanPrincipalAmount: Amount;
  activePrincipalAmount: Amount;
}>;

/** Bank-owned pricing; the Account domain prevents reuse on another deployment. */
export type LendingBankTerms = Readonly<{
  chainId: number;
  depositoryAddress: string;
  tokenId: number;
  termId: LendingTermId;
  savingsInterestBps: number;
  loanInterestBps: number;
  loanLateMs: number;
  expiresAt: number;
}>;

/** Funding permission is separate from the Account's maximum unsecured risk. */
export type LendingFacility = Readonly<{
  borrowerEntityId: string;
  chainId: number;
  depositoryAddress: string;
  jNonce: number;
  tokenId: number;
  termId: LendingTermId;
  maxPrincipal: bigint;
  expiresAt: number;
}>;

/**
 * What a borrower asked for and what the bank answered. `credit` is a credit
 * line, which has no term. `open` waits for a person at the bank.
 */
export type LendingRequest = Readonly<{
  requestId: string;
  borrowerEntityId: string;
  tokenId: number;
  termId: Exclude<LendingTermId, 'demand'> | 'credit';
  amount: bigint;
  createdAt: number;
  status: 'open' | 'approved' | 'refused';
  /** Empty unless refused. The borrower reads it. */
  reason: string;
}>;

/** `disputed` retires the Account claim; it does not assert full cash recovery. */
type LendingSavingsStatus = 'open' | 'queued' | 'closed' | 'disputed';
/**
 * `defaulted` remains repayable. Changing a receivable's status never changes
 * the bank's independent savings liabilities or creates payment capacity.
 */
export type LendingLoanStatus = 'opening' | 'active' | 'closing' | 'repaid' | 'defaulted' | 'disputed';

export interface LendingSavings {
  positionId: string;
  hubEntityId: string;
  lenderEntityId: string;
  tokenId: number;
  principalAmount: bigint;
  interestBps: number;
  termId: LendingTermId;
  termMs: number;
  createdAt: number;
  updatedAt: number;
  status: LendingSavingsStatus;
  /** First withdrawal admission order. Root-bound; timestamps can tie across Accounts. */
  closeOrder?: number;
}

export interface LendingLoan {
  requestId: string;
  loanId: string;
  hubEntityId: string;
  borrowerEntityId: string;
  tokenId: number;
  /** Remaining principal; historical draws live in their signed Account frames. */
  principalAmount: bigint;
  accruedAt: number;
  accruedInterest: bigint;
  interestRemainder: bigint;
  /** Paid amount plus current outstanding quote; final paid amount once repaid. */
  repaymentAmount: bigint;
  repaidAmount: bigint;
  interestBps: number;
  termId: LendingTermId;
  termMs: number;
  openedAt: number;
  lateMs: number;
  dueAt: number;
  updatedAt: number;
  status: LendingLoanStatus;
  /** Exact bank approval at origination; changing a facility cannot rewrite it. */
  approval?: LendingFacility;
}

export interface LendingState {
  savings: Map<string, LendingSavings>;
  loans: Map<string, LendingLoan>;
  /** Absence means the bank has authorized no new business. */
  terms?: Map<string, LendingBankTerms>;
  facilities?: Map<string, LendingFacility>;
  /** Absence means nobody has asked. */
  requests?: Map<string, LendingRequest>;
}
