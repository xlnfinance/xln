import type { AccountReplica, AccountTx } from '../../types/account';
import type { LendingBankTerms, LendingFacility, LendingTermId } from '../../types/finance/lending';
import type { EntityState } from '../../entity/types';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys, requireBigInt, requireMap } from '../../protocol/boundary-validation';
import { computeLendingInterest, LENDING_TERM_MS } from './state';
import { decodeLendingRequest, lendingRequestKey } from './requests';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { assertLendingClock, lendingMaximumAmount } from '../../protocol/dispute/lending-covenant';

const entityId = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error(code);
  return value;
};

const term = (value: unknown): LendingTermId => {
  if (value !== '1h' && value !== '1d' && value !== '1m' && value !== 'demand') throw new Error('LENDING_POLICY_TERM_INVALID');
  return value;
};
const address = (value: unknown): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{40}$/.test(value)) throw new Error('LENDING_POLICY_DOMAIN_INVALID');
  return value;
};
const rate = (value: unknown): number => {
  const result = requireBoundaryInteger(value, 'LENDING_POLICY_RATE_INVALID', 0);
  if (result > 10_000) throw new Error('LENDING_POLICY_RATE_INVALID');
  return result;
};

export const lendingTermsKey = (terms: Pick<LendingBankTerms, 'chainId' | 'depositoryAddress' | 'tokenId' | 'termId'>): string =>
  `${terms.chainId}:${terms.depositoryAddress}:${terms.tokenId}:${terms.termId}`;
export const lendingFacilityKey = (borrower: string, tokenId: number, termId: LendingTermId): string =>
  `${borrower}:${tokenId}:${termId}`;

/** Depository packs jNonce as (disputeEpoch << 40) | cooperativeSettlementSeq. An approval outlives
 * every settlement by agreement and ends only with a dispute. */
export const sameDisputeEpoch = (jNonce: number, other: number): boolean =>
  (BigInt(jNonce) >> 40n) === (BigInt(other) >> 40n);

export const decodeLendingBankTerms = (value: unknown): LendingBankTerms => {
  const data = requireBoundaryRecord(value, 'LENDING_TERMS_INVALID');
  requireExactBoundaryKeys(data, ['chainId', 'depositoryAddress', 'tokenId', 'termId', 'savingsInterestBps', 'loanInterestBps', 'loanLateMs', 'expiresAt'], [], 'LENDING_TERMS_FIELDS');
  const termId = term(data['termId']);
  if (termId === 'demand' && (data['loanInterestBps'] !== 0 || data['loanLateMs'] !== 0)) throw new Error('LENDING_DEMAND_SAVINGS_ONLY');
  const loanLateMs = requireBoundaryInteger(data['loanLateMs'], 'LENDING_POLICY_LATE_INVALID');
  const expiresAt = requireBoundaryInteger(data['expiresAt'], 'LENDING_POLICY_EXPIRY_INVALID');
  requireBoundaryInteger(expiresAt + LENDING_TERM_MS[termId] + loanLateMs, 'LENDING_POLICY_CLOCK_OVERFLOW');
  return {
    chainId: requireBoundaryInteger(data['chainId'], 'LENDING_POLICY_CHAIN_INVALID', 1),
    depositoryAddress: address(data['depositoryAddress']),
    tokenId: requireBoundaryInteger(data['tokenId'], 'LENDING_POLICY_TOKEN_INVALID', 1),
    termId,
    savingsInterestBps: rate(data['savingsInterestBps']),
    loanInterestBps: rate(data['loanInterestBps']),
    loanLateMs, expiresAt,
  };
};

export const decodeLendingFacility = (value: unknown): LendingFacility => {
  const data = requireBoundaryRecord(value, 'LENDING_FACILITY_INVALID');
  requireExactBoundaryKeys(data, ['borrowerEntityId', 'chainId', 'depositoryAddress', 'jNonce', 'tokenId', 'termId', 'maxPrincipal', 'expiresAt'], [], 'LENDING_FACILITY_FIELDS');
  if (data['termId'] === 'demand') throw new Error('LENDING_LOAN_TERM_REQUIRED');
  const borrower = data['borrowerEntityId'];
  if (typeof borrower !== 'string' || !/^0x[0-9a-f]{64}$/.test(borrower)) throw new Error('LENDING_FACILITY_BORROWER_INVALID');
  const maxPrincipal = requireBigInt(data['maxPrincipal'], 'LENDING_FACILITY_AMOUNT_INVALID', 0n);
  if (maxPrincipal > UINT256_MAX) throw new Error('LENDING_FACILITY_AMOUNT_INVALID');
  return {
    borrowerEntityId: borrower,
    chainId: requireBoundaryInteger(data['chainId'], 'LENDING_POLICY_CHAIN_INVALID', 1),
    depositoryAddress: address(data['depositoryAddress']),
    jNonce: requireBoundaryInteger(data['jNonce'], 'LENDING_FACILITY_NONCE_INVALID', 0),
    tokenId: requireBoundaryInteger(data['tokenId'], 'LENDING_POLICY_TOKEN_INVALID', 1),
    termId: term(data['termId']), maxPrincipal,
    expiresAt: requireBoundaryInteger(data['expiresAt'], 'LENDING_POLICY_EXPIRY_INVALID', 0),
  };
};

/** Validate policy authority when restoring, before it may authorize new money. */
export const validateLendingPolicies = (lending: Record<string, unknown>): void => {
  requireExactBoundaryKeys(lending, ['savings', 'loans'], ['terms', 'facilities', 'requests'], 'LENDING_BOOK_FIELDS');
  const withdrawalOrders = new Set<number>();
  for (const [key, raw] of requireMap(lending['savings'], 'LENDING_SAVINGS_MAP_INVALID')) {
    const savings = requireBoundaryRecord(raw, 'LENDING_SAVINGS_INVALID');
    if ('availableAmount' in savings || 'borrowedAmount' in savings) throw new Error('LENDING_ALLOCATION_MIGRATION_REQUIRED');
    if (savings['status'] === 'closing') throw new Error('LENDING_WITHDRAWAL_MIGRATION_REQUIRED');
    requireExactBoundaryKeys(
      savings,
      ['positionId', 'hubEntityId', 'lenderEntityId', 'tokenId', 'principalAmount', 'interestBps', 'termId', 'termMs', 'createdAt', 'updatedAt', 'status'],
      ['closeOrder'],
      'LENDING_SAVINGS_FIELDS',
    );
    const positionId = savings['positionId'];
    if (typeof positionId !== 'string' || positionId === '' || positionId !== key) throw new Error('LENDING_SAVINGS_KEY_INVALID');
    entityId(savings['hubEntityId'], 'LENDING_SAVINGS_ENTITY_INVALID');
    entityId(savings['lenderEntityId'], 'LENDING_SAVINGS_ENTITY_INVALID');
    requireBoundaryInteger(savings['tokenId'], 'LENDING_POLICY_TOKEN_INVALID', 1);
    const principalAmount = requireBigInt(savings['principalAmount'], 'LENDING_SAVINGS_AMOUNT_INVALID', 1n);
    const savingsInterestBps = rate(savings['interestBps']);
    if (
      principalAmount > UINT256_MAX
      || principalAmount + computeLendingInterest(principalAmount, savingsInterestBps) > UINT256_MAX
    ) throw new Error('LENDING_SAVINGS_AMOUNT_INVALID');
    const savingsTermId = term(savings['termId']);
    const termMs = requireBoundaryInteger(savings['termMs'], 'LENDING_WITHDRAWAL_CLOCK_INVALID', 1);
    if (termMs !== LENDING_TERM_MS[savingsTermId]) throw new Error('LENDING_SAVINGS_TERM_MS_INVALID');
    const status = savings['status'];
    if (status !== 'open' && status !== 'queued' && status !== 'closed' && status !== 'disputed') {
      throw new Error('LENDING_SAVINGS_STATUS_INVALID');
    }
    const opened = requireBoundaryInteger(savings['createdAt'], 'LENDING_WITHDRAWAL_CLOCK_INVALID', 0);
    // Never compared with createdAt: an Account clock may step back between two frames.
    requireBoundaryInteger(savings['updatedAt'], 'LENDING_WITHDRAWAL_CLOCK_INVALID');
    requireBoundaryInteger(opened + termMs, 'LENDING_WITHDRAWAL_CLOCK_INVALID');
    if (status === 'queued' || savings['closeOrder'] !== undefined) {
      const order = requireBoundaryInteger(savings['closeOrder'], 'LENDING_WITHDRAWAL_ORDER_INVALID', 1);
      if (status === 'open' || withdrawalOrders.has(order)) throw new Error('LENDING_WITHDRAWAL_ORDER_INVALID');
      withdrawalOrders.add(order);
    }
  }
  const assertKeys = (field: string, mapCode: string, keyCode: string, keyOf: (raw: unknown) => string): void => {
    if (lending[field] === undefined) return;
    for (const [key, raw] of requireMap(lending[field], mapCode)) if (key !== keyOf(raw)) throw new Error(keyCode);
  };
  assertKeys('terms', 'LENDING_TERMS_MAP_INVALID', 'LENDING_TERMS_KEY_INVALID', raw => lendingTermsKey(decodeLendingBankTerms(raw)));
  assertKeys('facilities', 'LENDING_FACILITIES_MAP_INVALID', 'LENDING_FACILITY_KEY_INVALID', raw => {
    const { borrowerEntityId, tokenId, termId } = decodeLendingFacility(raw);
    return lendingFacilityKey(borrowerEntityId, tokenId, termId);
  });
  assertKeys('requests', 'LENDING_REQUESTS_MAP_INVALID', 'LENDING_REQUEST_KEY_INVALID', raw => {
    const { borrowerEntityId, tokenId, termId } = decodeLendingRequest(raw);
    return lendingRequestKey(borrowerEntityId, tokenId, termId);
  });
  for (const [key, raw] of requireMap(lending['loans'], 'LENDING_LOANS_MAP_INVALID')) {
    const loan = requireBoundaryRecord(raw, 'LENDING_LOAN_INVALID');
    if ('lenderEntityId' in loan || 'positionId' in loan) throw new Error('LENDING_ALLOCATION_MIGRATION_REQUIRED');
    requireExactBoundaryKeys(
      loan,
      [
        'requestId', 'loanId', 'hubEntityId', 'borrowerEntityId', 'tokenId',
        'principalAmount', 'accruedAt', 'accruedInterest', 'interestRemainder',
        'repaymentAmount', 'repaidAmount', 'interestBps', 'termId', 'termMs',
        'openedAt', 'lateMs', 'dueAt', 'updatedAt', 'status',
      ],
      ['approval'],
      'LENDING_LOAN_FIELDS',
    );
    const loanId = loan['loanId'];
    if (typeof loanId !== 'string' || loanId === '' || loanId !== key) throw new Error('LENDING_LOAN_KEY_INVALID');
    const requestId = loan['requestId'];
    if (typeof requestId !== 'string' || requestId === '') throw new Error('LENDING_LOAN_REQUEST_ID_INVALID');
    entityId(loan['hubEntityId'], 'LENDING_LOAN_ENTITY_INVALID');
    entityId(loan['borrowerEntityId'], 'LENDING_LOAN_ENTITY_INVALID');
    requireBoundaryInteger(loan['tokenId'], 'LENDING_POLICY_TOKEN_INVALID', 1);
    const loanTermId = term(loan['termId']);
    if (loanTermId === 'demand') throw new Error('LENDING_LOAN_TERM_REQUIRED');
    if (loan['termMs'] !== LENDING_TERM_MS[loanTermId]) throw new Error('LENDING_LOAN_TERM_MS_INVALID');
    const loanStatus = loan['status'];
    if (
      loanStatus !== 'opening'
      && loanStatus !== 'active'
      && loanStatus !== 'repaid'
      && loanStatus !== 'defaulted'
      && loanStatus !== 'disputed'
    ) throw new Error('LENDING_LOAN_STATUS_INVALID');
    assertLendingClock({ principal: loan['principalAmount'], interestBps: loan['interestBps'], openedAt: loan['openedAt'],
      accruedAt: loan['accruedAt'], accruedInterest: loan['accruedInterest'], interestRemainder: loan['interestRemainder'],
      termMs: loan['termMs'], lateMs: loan['lateMs'] });
    if (loanStatus !== 'repaid' && loan['principalAmount'] === 0n) {
      throw new Error('LENDING_LOAN_STATUS_AMOUNT_INVALID');
    }
    if (
      loanStatus === 'repaid'
      && (loan['principalAmount'] !== 0n || loan['accruedInterest'] !== 0n || loan['interestRemainder'] !== 0n)
    ) throw new Error('LENDING_LOAN_STATUS_AMOUNT_INVALID');
    if (loan['dueAt'] !== Number(loan['openedAt']) + Number(loan['termMs'])) throw new Error('LENDING_LOAN_DUE_AT_INVALID');
    requireBoundaryInteger(loan['updatedAt'], 'LENDING_LOAN_CLOCK_INVALID', 0);
    const repaidAmount = requireBigInt(loan['repaidAmount'], 'LENDING_LOAN_AMOUNT_INVALID', 0n);
    const repaymentAmount = requireBigInt(loan['repaymentAmount'], 'LENDING_LOAN_AMOUNT_INVALID', 0n);
    if (
      repaidAmount > UINT256_MAX
      || repaymentAmount > UINT256_MAX
      || repaymentAmount < repaidAmount
      || (loanStatus === 'repaid' && repaymentAmount !== repaidAmount)
    ) {
      throw new Error('LENDING_LOAN_AMOUNT_INVALID');
    }
    if (loan['approval'] !== undefined) {
      const approval = decodeLendingFacility(loan['approval']);
      if (approval.borrowerEntityId !== loan['borrowerEntityId'] || approval.tokenId !== loan['tokenId'] || approval.termId !== loan['termId']) throw new Error('LENDING_LOAN_APPROVAL_BINDING');
    }
  }
};

const bankTermsForAccount = (state: EntityState, account: AccountReplica, tokenId: number, termId: LendingTermId): LendingBankTerms | undefined =>
  state.lending?.terms?.get(lendingTermsKey({ ...account.state.domain, tokenId, termId }));

/** This is bank acceptance policy, not a second Account settlement authority.
 * A peer cannot choose a coupon and make the bank automatically countersign it.
 * Already committed or already-signed local proposals retain their authority. */
export const bankSavingsAdmissionError = (state: EntityState, account: AccountReplica, tx: AccountTx, now: number): string | undefined => {
  if (tx.type !== 'lending_fund' || tx.data.hubEntityId !== state.entityId) return undefined;
  if (state.lending?.savings.has(tx.data.positionId)) return 'LENDING_POSITION_ALREADY_EXISTS';
  const terms = bankTermsForAccount(state, account, tx.data.tokenId, tx.data.termId);
  if (!terms || terms.expiresAt <= now) return 'LENDING_BANK_TERMS_UNAVAILABLE';
  if (terms.savingsInterestBps !== tx.data.interestBps) return 'LENDING_SAVINGS_RATE_NOT_APPROVED';
  return undefined;
};

export const approvedLendingDraw = (
  state: EntityState, account: AccountReplica, borrower: string,
  request: Extract<AccountTx, { type: 'lending_borrow_request' }>['data'], now: number,
): { ok: true; approval: LendingFacility; interestBps: number; lateMs: number } | { ok: false; reason: string } => {
  if (request.termId === 'demand') return { ok: false, reason: 'loan requires a fixed term' };
  const terms = bankTermsForAccount(state, account, request.tokenId, request.termId);
  if (!terms || terms.expiresAt <= now) return { ok: false, reason: 'bank terms unavailable' };
  if (terms.loanInterestBps > request.maxInterestBps) return { ok: false, reason: 'bank rate exceeds requested maximum' };
  if (terms.loanLateMs > request.maxLateMs) return { ok: false, reason: 'bank late-interest window exceeds requested maximum' };
  const termMs = LENDING_TERM_MS[request.termId];
  if (!Number.isSafeInteger(now + termMs + terms.loanLateMs)) {
    return { ok: false, reason: 'loan exceeds maximum protocol bounds' };
  }
  const maxRepayment = lendingMaximumAmount({
    principal: request.amount,
    interestBps: terms.loanInterestBps,
    openedAt: now,
    accruedAt: now,
    accruedInterest: 0n,
    interestRemainder: 0n,
    termMs,
    lateMs: terms.loanLateMs,
  });
  if (maxRepayment > UINT256_MAX) {
    return { ok: false, reason: 'loan exceeds maximum protocol bounds' };
  }
  if (terms.loanInterestBps > 0 && computeLendingInterest(request.amount, terms.loanInterestBps) === 0n) {
    return { ok: false, reason: 'loan amount below minimum interest threshold' };
  }
  const approval = state.lending?.facilities?.get(lendingFacilityKey(borrower, request.tokenId, request.termId));
  if (!approval || approval.expiresAt <= now || approval.maxPrincipal === 0n) return { ok: false, reason: 'no active bank approval' };
  const domain = account.state.domain;
  if (
    approval.chainId !== domain.chainId
    || approval.depositoryAddress !== domain.depositoryAddress
    || !sameDisputeEpoch(approval.jNonce, account.state.jNonce)
  ) {
    return { ok: false, reason: 'approval belongs to another Account epoch' };
  }
  for (const position of state.lending?.savings.values() ?? []) {
    if (position.status === 'queued' && position.lenderEntityId === borrower && position.tokenId === request.tokenId) {
      return { ok: false, reason: 'pending withdrawal takes priority on this Account' };
    }
  }
  let reserved = 0n;
  for (const loan of state.lending?.loans.values() ?? []) {
    if (loan.borrowerEntityId !== borrower || loan.status === 'repaid' || loan.status === 'disputed') continue;
    if (loan.status === 'defaulted' || (loan.status !== 'opening' && loan.dueAt <= now)) {
      return { ok: false, reason: 'borrower has defaulted or overdue loan' };
    }
    if (loan.tokenId === request.tokenId && loan.termId === request.termId) {
      // LendingFacility.maxPrincipal caps principal (core/types/finance/lending.ts:15, CreditOfficer);
      // max coupon/interest exposure (lendingMaximumAmount) is enforced separately by accountLendingRisk.
      reserved += loan.principalAmount;
    }
  }
  if (reserved + request.amount > approval.maxPrincipal) return { ok: false, reason: 'approved facility exhausted' };
  return { ok: true, approval, interestBps: terms.loanInterestBps, lateMs: terms.loanLateMs };
};
