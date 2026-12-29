import { requireBigInt, requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../protocol/boundary-validation';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { compareStableText } from '../../protocol/serialization';
import type { LendingRequest, LendingState, LendingTermId } from '../../types/finance/lending';

const REASON_MAX_LENGTH = 280;
export const OPEN_REQUESTS_SHOWN = 100;

/** Without published terms there is nothing to ask for, so only the tokens and terms of the bank itself take room in its state. */
const NOT_KEPT: ReadonlySet<string> = new Set([
  'borrower authorization expired',
  'loan requires a fixed term',
  'bank terms unavailable',
  'loan exceeds maximum protocol bounds',
]);

/** Only a person at the bank can change these. Any other refusal follows from the terms or the Account and is itself the answer. */
const PERSON_DECIDES: ReadonlySet<string> = new Set([
  'no active bank approval',
  'approval belongs to another Account epoch',
  'approved facility exhausted',
]);

export const lendingRequestKey = (borrower: string, tokenId: number, termId: LendingTermId | 'credit'): string =>
  `${borrower}:${tokenId}:${termId}`;

export const requireRefusalReason = (value: unknown): string => {
  if (typeof value !== 'string' || value === '' || value !== value.trim() || value.length > REASON_MAX_LENGTH) {
    throw new Error('LENDING_REFUSAL_REASON_INVALID');
  }
  return value;
};

/**
 * The bank keeps the newest request per borrower, token and term. A borrower who
 * asks again replaces the old one, so requests can never fill the bank's state.
 */
export const putLendingRequest = (lending: LendingState, request: LendingRequest): void => {
  // No Account can hold more, so nobody can grant it, and the stored form refuses it.
  if (request.amount > UINT256_MAX) return;
  lending.requests ??= new Map();
  lending.requests.set(lendingRequestKey(request.borrowerEntityId, request.tokenId, request.termId), request);
};

/** A loan that the bank did not fund: a person decides, or the reason is already the answer. */
export const putDeclinedLoanRequest = (
  lending: LendingState,
  request: { requestId: string; borrowerEntityId: string; tokenId: number; termId: LendingTermId; amount: bigint },
  createdAt: number,
  reason: string,
): void => {
  if (request.termId === 'demand' || NOT_KEPT.has(reason)) return;
  putLendingRequest(lending, {
    requestId: request.requestId, borrowerEntityId: request.borrowerEntityId,
    tokenId: request.tokenId, termId: request.termId, amount: request.amount, createdAt,
    ...(PERSON_DECIDES.has(reason) ? { status: 'open' as const, reason: '' } : { status: 'refused' as const, reason }),
  });
};

const unpaidPrincipal = (lending: LendingState, { borrowerEntityId, tokenId, termId }: LendingRequest): bigint =>
  [...lending.loans.values()].reduce((sum, loan) => {
    const counts = loan.borrowerEntityId === borrowerEntityId && loan.tokenId === tokenId && loan.termId === termId
      && loan.status !== 'repaid' && loan.status !== 'disputed';
    return counts ? sum + loan.principalAmount : sum;
  }, 0n);

/**
 * A grant that covers the request is its answer, also after a refusal: the newest word of the bank stands.
 * A facility caps all unpaid loans of its term together, so it must cover the running ones as well.
 * A smaller grant changes nothing, so an open request still waits for a word from the bank.
 */
export const approveCoveredRequest = (
  lending: LendingState | undefined, borrower: string, tokenId: number, termId: LendingTermId | 'credit', granted: bigint,
): void => {
  const request = lending?.requests?.get(lendingRequestKey(borrower, tokenId, termId));
  if (!lending || !request || granted < request.amount + unpaidPrincipal(lending, request)) return;
  putLendingRequest(lending, { ...request, status: 'approved', reason: '' });
};

/** What waits for a person at the bank, longest first. A view takes no more at once; the next ones follow as these are answered. */
export const openLendingRequests = (lending: LendingState | undefined): LendingRequest[] =>
  [...lending?.requests?.values() ?? []]
    .filter(request => request.status === 'open')
    .sort((left, right) =>
      left.createdAt - right.createdAt
      || compareStableText(left.requestId, right.requestId)
      || compareStableText(left.borrowerEntityId, right.borrowerEntityId),
    )
    .slice(0, OPEN_REQUESTS_SHOWN);

export const decodeLendingRequest = (value: unknown): LendingRequest => {
  const data = requireBoundaryRecord(value, 'LENDING_REQUEST_INVALID');
  requireExactBoundaryKeys(data, ['requestId', 'borrowerEntityId', 'tokenId', 'termId', 'amount', 'createdAt', 'status', 'reason'], [], 'LENDING_REQUEST_FIELDS');
  const { requestId, borrowerEntityId, termId, status, reason } = data;
  if (termId !== 'credit' && termId !== '1h' && termId !== '1d' && termId !== '1m') throw new Error('LENDING_REQUEST_TERM_INVALID');
  if (typeof requestId !== 'string' || !(termId === 'credit' ? /^credit-[0-9a-f]{16}$/ : /^borrow-[0-9a-f]{16}$/).test(requestId)) throw new Error('LENDING_REQUEST_ID_INVALID');
  if (typeof borrowerEntityId !== 'string' || !/^0x[0-9a-f]{64}$/.test(borrowerEntityId)) throw new Error('LENDING_REQUEST_BORROWER_INVALID');
  if (status !== 'open' && status !== 'approved' && status !== 'refused') throw new Error('LENDING_REQUEST_STATUS_INVALID');
  // Only a refused request carries a reason. Validate its text after checking that binding.
  if (typeof reason !== 'string' || (status === 'refused') !== (reason !== '')) {
    throw new Error('LENDING_REQUEST_REASON_INVALID');
  }
  if (status === 'refused') requireRefusalReason(reason);
  const amount = requireBigInt(data['amount'], 'LENDING_REQUEST_AMOUNT_INVALID', 1n);
  if (amount > UINT256_MAX) throw new Error('LENDING_REQUEST_AMOUNT_INVALID');
  return {
    requestId, borrowerEntityId,
    tokenId: requireBoundaryInteger(data['tokenId'], 'LENDING_POLICY_TOKEN_INVALID', 1),
    termId, amount,
    createdAt: requireBoundaryInteger(data['createdAt'], 'LENDING_REQUEST_CLOCK_INVALID', 0),
    status, reason,
  };
};
