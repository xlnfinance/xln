/** What a wallet reads from a bank and sends to it. Every wallet, also the console, uses these shapes. */
import type { EntityTx } from '../../../types/entity-tx';
import type { LendingBankTerms, LendingFacility, LendingLoanStatus, LendingPrincipalTotals, LendingRequest, LendingTermId } from '../../../types/finance/lending';
import { decodeLendingBankTerms, decodeLendingFacility } from '../../../books/lend/policy';
import { decodeLendingRequest } from '../../../books/lend/requests';
import { isTokenId } from '../../../protocol/units';
import { computeLendingInterest, LENDING_TERM_MS, lendingLoanMaximumAmount, normalizeInterestBps, normalizeLendingTerm } from '../../../books/lend/state';

/**
 * A bank's committed stance for one asset and term in this Account's domain.
 * `not-lending`: terms were published but are withdrawn or expired.
 * `none`: the bank has never published terms here.
 */
type BankOffer = { kind: 'active'; terms: LendingBankTerms } | { kind: 'not-lending' } | { kind: 'none' };

export function bankOfferFor(
  terms: readonly LendingBankTerms[], domain: { chainId: number; depositoryAddress: string },
  tokenId: number, termId: LendingTermId, now: number,
): BankOffer {
  const committed = terms.find(value => value.tokenId === tokenId && value.termId === termId
    && value.chainId === domain.chainId && value.depositoryAddress === domain.depositoryAddress);
  if (!committed) return { kind: 'none' };
  return committed.expiresAt > now ? { kind: 'active', terms: committed } : { kind: 'not-lending' };
}

export const percentOf = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

/** The hundredths of a percent that a bank signs. A blank rate is refused: it would sign 0%. */
export const bpsFromPercent = (text: string): number => {
  const percent = text.trim().replace(',', '.');
  const bps = Math.round(Number(percent) * 100);
  if (!/^\d+(\.\d{1,2})?$/.test(percent) || bps > 10_000) throw new Error('Enter the rate in percent, from 0 to 100, with at most two decimals.');
  return bps;
};

export type LendingSavings = {
	positionId: string;
	hubEntityId: string;
	lenderEntityId: string;
	tokenId: number;
	principalAmount: bigint;
	closeAmount: bigint;
	matured: boolean;
	/** End of a fixed term. Savings on demand have none. */
	maturesAt: number | null;
	rateExpiresAt: number | null;
	interestBps: number;
	termId: LendingTermId;
	status: string;
	updatedAt: number;
};

export type LendingLoan = {
	loanId: string;
	requestId: string;
	hubEntityId: string;
	borrowerEntityId: string;
	tokenId: number;
	principalAmount: bigint;
	accruedAt: number;
	accruedInterest: bigint;
	interestRemainder: bigint;
	repaymentAmount: bigint;
	repaidAmount: bigint;
	interestBps: number;
	termId: LendingTermId;
	dueAt: number;
	openedAt: number;
	termMs: number;
	lateMs: number;
	status: string;
};

export type HubClockAnchor = {
	hubNowMs: number;
	observedMonoMs: number;
};

const monotonicNowMs = (): number =>
	typeof performance === 'object' && performance !== null && typeof performance.now === 'function' ? performance.now() : Number.NaN;

export type LendingState = {
	hubEntityId: string;
	savings: LendingSavings[];
	requestId: string | null;
	/** How far the clock of the bank is ahead of this device. */
	bankAheadMs: number;
	/** Monotonic anchor so elapsed time since the hub response ignores local Date.now() jumps. */
	hubClock?: HubClockAnchor;
	loans: LendingLoan[];
	terms: LendingBankTerms[];
	facilities: LendingFacility[];
	requestStatus: LendingLoanStatus | 'unseen' | 'not-funded' | null;
	/** What this wallet asked the bank for, with the answer. Absent when it asked nothing. */
	requests?: LendingRequest[];
	totalsByToken: LendingPrincipalTotals<bigint>[];
};

const money = (value: unknown, field: string): bigint => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new Error(`LENDING_MONEY_INVALID:${field}`);
  }
  return BigInt(value);
};

const record = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`LENDING_RECORD_INVALID:${field}`);
  return value as Record<string, unknown>;
};

const clock = (value: unknown, minimum: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum)
    throw new Error('Invalid loan clock');
  return value;
};

const interest = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new Error('LENDING_INTEREST_INVALID');
  return normalizeInterestBps(value);
};

const positiveTokenId = (value: unknown, field: string): number => {
  if (!isTokenId(value) || value <= 0)
    throw new Error(`LENDING_TOKEN_ID_INVALID:${field}`);
  return value;
};

const term = normalizeLendingTerm;

const decodePrincipalTotals = (rows: unknown, selected?: number): LendingPrincipalTotals<bigint>[] => {
  if (!Array.isArray(rows)) throw new Error('LENDING_TOTALS_BY_TOKEN_REQUIRED');
  const seen = new Set<number>();
  const totals = rows.map((value: unknown) => {
    const row = record(value, 'totalsByToken');
    const tokenId = positiveTokenId(row['tokenId'], 'totalsByToken.tokenId');
    if (seen.has(tokenId)) throw new Error('LENDING_TOTALS_TOKEN_DUPLICATE');
    seen.add(tokenId);
    return {
      tokenId,
      savingsPrincipalAmount: money(row['savingsPrincipalAmount'], 'totalsByToken.savingsPrincipalAmount'),
      loanPrincipalAmount: money(row['loanPrincipalAmount'], 'totalsByToken.loanPrincipalAmount'),
      activePrincipalAmount: money(row['activePrincipalAmount'], 'totalsByToken.activePrincipalAmount'),
    };
  });
  if (selected !== undefined && (totals.length !== 1 || !seen.has(selected))) {
    throw new Error('LENDING_TOTALS_TOKEN_MISMATCH');
  }
  return totals;
};

export function decodeLendingState(
  result: Record<string, unknown>,
  input: { hubEntityId: string; requestId?: string; tokenId?: number },
): LendingState {
  if (!Array.isArray(result['savings']) || !Array.isArray(result['loans']))
    throw new Error('Bank lending book schema mismatch');
  const savings = result['savings'].map(value => record(value, 'savings'));
  const loans = result['loans'].map(value => record(value, 'loans'));
  const totalsByToken = decodePrincipalTotals(result['totalsByToken'], input.tokenId);
  if (!Array.isArray(result['terms']) || !Array.isArray(result['facilities']))
    throw new Error('Bank lending policy unavailable');
  const requests = result['requests'];
  if (requests !== undefined && !Array.isArray(requests)) throw new Error('Bank lending requests unavailable');
  const requestStatus = result['requestStatus'];
  const requestId = input.requestId ?? null;
  if (result['requestId'] !== requestId) throw new Error('Borrower request response mismatch');
  if (
    requestStatus !== null &&
    requestStatus !== 'unseen' &&
    requestStatus !== 'not-funded' &&
    requestStatus !== 'opening' &&
    requestStatus !== 'active' &&
    requestStatus !== 'closing' &&
    requestStatus !== 'repaid' &&
    requestStatus !== 'defaulted' &&
    requestStatus !== 'disputed'
  )
    throw new Error('Invalid borrower request status');
  const hubNowMs = clock(result['now'], 1);
  return {
    requestId,
    bankAheadMs: hubNowMs - Date.now(),
    hubClock: { hubNowMs, observedMonoMs: monotonicNowMs() },
    requestStatus,
    hubEntityId: String(result['hubEntityId'] || input.hubEntityId),
    terms: result['terms'].map(decodeLendingBankTerms),
    facilities: result['facilities'].map((value: unknown) => {
      const facility = record(value, 'facility');
      return decodeLendingFacility({
        ...facility,
        maxPrincipal: money(facility['maxPrincipal'], 'facility.maxPrincipal'),
      });
    }),
    ...(requests === undefined ? {} : { requests: requests.map((value: unknown) => {
      const request = record(value, 'request');
      return decodeLendingRequest({ ...request, amount: money(request['amount'], 'request.amount') });
    }) }),
    savings: savings.map(pool => ({
      positionId: String(pool['positionId'] || ''),
      hubEntityId: String(pool['hubEntityId'] || ''),
      lenderEntityId: String(pool['lenderEntityId'] || ''),
      tokenId: positiveTokenId(pool['tokenId'], 'pool.tokenId'),
      principalAmount: money(pool['principalAmount'], 'pool.principalAmount'),
      closeAmount: money(pool['closeAmount'], 'pool.closeAmount'),
      matured: pool['matured'] === true,
      maturesAt: pool['termId'] === 'demand' ? null : clock(pool['createdAt'], 0) + clock(pool['termMs'], 1),
      rateExpiresAt:
        pool['termId'] === 'demand' && (pool['status'] === 'open' || pool['status'] === 'queued')
          ? clock(pool['rateExpiresAt'], 1)
          : null,
      interestBps: interest(pool['interestBps']),
      termId: term(pool['termId']),
      status: String(pool['status'] || ''),
      updatedAt: clock(pool['updatedAt'], 0),
    })),
    loans: loans.map(loan => ({
      loanId: String(loan['loanId'] || ''),
      requestId: String(loan['requestId'] || ''),
      hubEntityId: String(loan['hubEntityId'] || ''),
      borrowerEntityId: String(loan['borrowerEntityId'] || ''),
      tokenId: positiveTokenId(loan['tokenId'], 'loan.tokenId'),
      principalAmount: money(loan['principalAmount'], 'loan.principalAmount'),
      accruedAt: clock(loan['accruedAt'], 0),
      accruedInterest: money(loan['accruedInterest'], 'loan.accruedInterest'),
      interestRemainder: money(loan['interestRemainder'], 'loan.interestRemainder'),
      repaymentAmount: money(loan['repaymentAmount'], 'loan.repaymentAmount'),
      repaidAmount: money(loan['repaidAmount'], 'loan.repaidAmount'),
      interestBps: interest(loan['interestBps']),
      termId: term(loan['termId']),
      dueAt: clock(loan['dueAt'], 0),
      openedAt: clock(loan['openedAt'], 0),
      termMs: clock(loan['termMs'], 1),
      lateMs: clock(loan['lateMs'], 0),
      status: String(loan['status'] || ''),
    })),
    totalsByToken,
  };
}

/** 'lend-<16 hex>' / 'borrow-<16 hex>', the frontend's intent id shape. */
function newIntentId(prefix: 'lend' | 'borrow'): string {
	const bytes = new Uint8Array(8);
	crypto.getRandomValues(bytes);
	return `${prefix}-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function buildLendingOfferTx(input: { hubEntityId: string; tokenId: number; amount: bigint; termId: LendingTermId; interestBps: number }): EntityTx {
	if (typeof input.amount !== 'bigint' || input.amount <= 0n) throw new Error('LENDING_OFFER_AMOUNT_MUST_BE_POSITIVE');
	const termId = normalizeLendingTerm(input.termId);
	const interestBps = normalizeInterestBps(input.interestBps);
	return {
		type: 'lendingOffer',
		data: {
			positionId: newIntentId('lend'),
			hubEntityId: input.hubEntityId,
			tokenId: input.tokenId,
			amount: input.amount,
			termId,
			interestBps,
		},
	};
}

/** The bank refuses a loan request that is older than this. */
export const BORROW_REQUEST_MS = 5 * 60_000;

export function buildLendingBorrowTx(input: { hubEntityId: string; tokenId: number; amount: bigint; termId: LendingTermId; maxInterestBps: number; maxLateMs: number }): EntityTx {
	if (typeof input.amount !== 'bigint' || input.amount <= 0n) throw new Error('LENDING_BORROW_AMOUNT_MUST_BE_POSITIVE');
	const termId = normalizeLendingTerm(input.termId);
	if (termId === 'demand') throw new Error('LENDING_LOAN_TERM_REQUIRED');
	const expiresAt = Date.now() + BORROW_REQUEST_MS;
	if (
		!Number.isSafeInteger(input.maxLateMs) ||
		input.maxLateMs < 0 ||
		!Number.isSafeInteger(expiresAt + LENDING_TERM_MS[termId] + input.maxLateMs)
	) {
		throw new Error('LENDING_MAX_LATE_WINDOW_INVALID');
	}
	const maxInterestBps = normalizeInterestBps(input.maxInterestBps);
	return {
		type: 'lendingBorrow',
		data: {
			requestId: newIntentId('borrow'),
			expiresAt,
			maxLateMs: input.maxLateMs,
			hubEntityId: input.hubEntityId,
			tokenId: input.tokenId,
			amount: input.amount,
			termId,
			maxInterestBps,
		},
	};
}

export const isLendingLoanRepayable = (loan: LendingLoan): boolean =>
	(loan.status === 'active' || loan.status === 'defaulted') && loan.repaymentAmount > loan.repaidAmount;

export function buildLendingRepayTx(loan: LendingLoan, borrowerEntityId: string, amount?: bigint): EntityTx {
	if (!isLendingLoanRepayable(loan)) throw new Error(`Loan ${loan.loanId} has no repayable claim`);
	if (loan.borrowerEntityId.trim().toLowerCase() !== borrowerEntityId) throw new Error('Only the borrower repays this loan');
	// Debit only the committed-time amount due, bounded by the signed covenant.
	const remaining = amount ?? lendingLoanMaximumAmount(loan);
	if (remaining <= 0n) throw new Error('Nothing left to repay');
	return { type: 'lendingRepay', data: { hubEntityId: loan.hubEntityId, loanId: loan.loanId, tokenId: loan.tokenId, amount: remaining } };
}

/** The bank pays the savings back inside the Account. */
export const buildLendingCloseTx = (savings: Pick<LendingSavings, 'hubEntityId' | 'positionId'>): EntityTx =>
  ({ type: 'lendingClosePosition', data: { hubEntityId: savings.hubEntityId, positionId: savings.positionId } });

/**
 * Taking the earlier of local `nowMs` and the hub's projected clock (anchored
 * monotonically when available) ensures neither a backward nor forward device
 * clock jump hides the early-close coupon-forfeiture warning.
 */
export const lendingCloseEvaluationNow = (
  nowMs: number,
  hubClockOrAhead?: number | HubClockAnchor,
  currentMonoMs?: number,
): number => {
  if (typeof hubClockOrAhead === 'object' && hubClockOrAhead !== null) {
    if (!Number.isFinite(hubClockOrAhead.hubNowMs)) return nowMs;
    const monoNow = currentMonoMs ?? monotonicNowMs();
    const elapsed = monoNow - hubClockOrAhead.observedMonoMs;
    const projectedHubNow = Number.isFinite(elapsed) && elapsed >= 0
      ? hubClockOrAhead.hubNowMs + elapsed
      : hubClockOrAhead.hubNowMs;
    return Math.min(nowMs, projectedHubNow);
  }
  return typeof hubClockOrAhead === 'number' && Number.isFinite(hubClockOrAhead)
    ? Math.min(nowMs, nowMs + hubClockOrAhead)
    : nowMs;
};

/** A fixed term that is closed before its end pays no interest. Null when the term is over or has no end. */
export const earlyCloseLoss = (
  savings: Pick<LendingSavings, 'maturesAt' | 'principalAmount' | 'interestBps'>, now: number,
): { endsAt: number; interest: bigint } | null => savings.maturesAt === null || now >= savings.maturesAt ? null
  : { endsAt: savings.maturesAt, interest: computeLendingInterest(savings.principalAmount, savings.interestBps) };
