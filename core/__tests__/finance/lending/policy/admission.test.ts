import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect, test } from 'bun:test';
import { handleLendingPolicy } from '../../../../entity/tx/handlers/payments/lending-policy';
import { lendingRequestKey, putLendingRequest } from '../../../../books/lend/requests';
import { validateLendingPolicies } from '../../../../books/lend/policy';
import { summarizeLendingState } from '../../../../books/lend/state';
import { safeStringify } from '../../../../protocol/serialization';
import { addr, entity, makeJurisdiction, makeState } from '../../../helpers/cross-j';
import type { EntityTx } from '../../../../types/entity-tx';

const BANK = entity('11');
const BORROWER = entity('22');
const jurisdiction = makeJurisdiction('bank-policy-admission', 31337, 'dd', 'ee');
const terms = {
  chainId: jurisdiction.chainId,
  depositoryAddress: jurisdiction.depositoryAddress,
  tokenId: 1,
  termId: '1h' as const,
  savingsInterestBps: 100,
  loanInterestBps: 200,
  loanLateMs: 3_600_000,
  expiresAt: 9_000_000,
};
const facility = {
  borrowerEntityId: BORROWER,
  tokenId: 1,
  termId: '1h' as const,
  maxPrincipal: 2_500n,
  expiresAt: 9_000_000,
};
type PolicyTx = Extract<EntityTx, { type: 'lendingSetTerms' | 'lendingApprove' }>;
const injectedFacility = { ...facility, chainId: 31338, depositoryAddress: addr('44'), jNonce: 99 };
const extraEnvelope = { type: 'lendingSetTerms' as const, data: terms, untrustedExtra: true };

const cases: Array<{ tx: PolicyTx; rejection: string }> = [
  {
    tx: { type: 'lendingApprove', data: injectedFacility },
    rejection: 'LENDING_POLICY_INPUT_DATA_FIELDS:missing=none:extra=chainId,depositoryAddress,jNonce',
  },
  { tx: extraEnvelope, rejection: 'LENDING_POLICY_INPUT_FIELDS:missing=none:extra=untrustedExtra' },
  {
    tx: { type: 'lendingSetTerms', data: { ...terms, depositoryAddress: `0x${'DD'.repeat(20)}` } },
    rejection: 'LENDING_POLICY_DOMAIN_INVALID',
  },
  {
    tx: { type: 'lendingSetTerms', data: { ...terms, savingsInterestBps: -1 } },
    rejection: 'LENDING_POLICY_INPUT_DATA_SAVINGSINTERESTBPS:-1',
  },
  {
    tx: { type: 'lendingSetTerms', data: { ...terms, expiresAt: Number.MAX_SAFE_INTEGER } },
    rejection: 'LENDING_POLICY_CLOCK_OVERFLOW:9007199261940992',
  },
  {
    tx: { type: 'lendingApprove', data: { ...facility, termId: 'demand' } },
    rejection: 'LENDING_POLICY_INPUT_DATA_TERMID_VALUE',
  },
  {
    tx: { type: 'lendingApprove', data: { ...facility, maxPrincipal: -1n } },
    rejection: 'LENDING_FACILITY_AMOUNT_INVALID',
  },
  {
    tx: { type: 'lendingApprove', data: { ...facility, expiresAt: -1 } },
    rejection: 'LENDING_POLICY_INPUT_DATA_EXPIRESAT:-1',
  },
  {
    tx: { type: 'lendingApprove', data: { ...facility, expectedJNonce: -1 } },
    rejection: 'LENDING_POLICY_INPUT_DATA_EXPECTEDJNONCE:-1',
  },
];

for (const { tx, rejection } of cases)
  test(`local bank policy rejects before mutation: ${rejection}`, () => {
    const state = makeState(BANK, addr('33'), jurisdiction, BORROWER);
    state.profile = { ...state.profile, isHub: true };
    const before = safeStringify(state);
    expect(() => handleLendingPolicy(state, tx)).toThrow(rejection);
    expect(safeStringify(state)).toBe(before);
    try {
      handleLendingPolicy(state, tx);
      throw new Error('MALFORMED_POLICY_ACCEPTED');
    } catch (error) {
      expect(error).toMatchObject({ disposition: 'reject', rejection });
    }
  });

test('lendingApprove enforces expectedJNonce when provided across finality bumps', () => {
  const state = makeState(BANK, addr('33'), jurisdiction, BORROWER);
  state.profile = { ...state.profile, isHub: true };
  const account = state.accounts.get(BORROWER)!;

  const ok = handleLendingPolicy(state, { type: 'lendingApprove', data: { ...facility, expectedJNonce: account.state.jNonce } });
  expect(ok.newState.lending?.facilities?.size).toBe(1);

  state.accounts.set(BORROWER, {
    ...account,
    state: { ...account.state, jNonce: account.state.jNonce + 1 },
  });
  const beforeMismatch = safeStringify(state);
  expect(() =>
    handleLendingPolicy(state, { type: 'lendingApprove', data: { ...facility, expectedJNonce: 0 } }),
  ).toThrow('LENDING_FACILITY_EPOCH_MISMATCH');
  expect(safeStringify(state)).toBe(beforeMismatch);
});

test('a person at the bank refuses an open request with a reason the borrower reads', () => {
  const state = makeState(BANK, addr('33'), jurisdiction, BORROWER);
  const requestId = 'borrow-1111111111111111';
  const waiting = {
    requestId, borrowerEntityId: BORROWER, tokenId: 1, termId: '1h' as const,
    amount: 2_500n, createdAt: 1, status: 'open' as const, reason: '',
  };
  state.lending = { savings: new Map(), loans: new Map() };
  putLendingRequest(state.lending, waiting);
  const refuse = (data: Partial<Extract<EntityTx, { type: 'lendingRefuse' }>['data']> = {}) => handleLendingPolicy(createEntityFrameCandidateState(state), { type: 'lendingRefuse', data: { borrowerEntityId: BORROWER, requestId, reason: 'Too much for now', ...data } });
  expect(() => refuse()).toThrow('LENDING_POLICY_BANK_REQUIRED');
  state.profile = { ...state.profile, isHub: true };
  const before = safeStringify(state);
  for (const reason of [' late', 'late\uFEFF', 'x'.repeat(281)]) {
    expect(() => refuse({ reason })).toThrow('LENDING_REFUSAL_REASON_INVALID');
  }
  expect(() => refuse({ reason: '' })).toThrow('LENDING_POLICY_INPUT_DATA_REASON');
  expect(() => refuse({ borrowerEntityId: BANK })).toThrow(`LENDING_REQUEST_NOT_OPEN:${requestId}`);

  const refused = refuse().newState;
  expect(safeStringify(state)).toBe(before);
  const answer = { ...waiting, status: 'refused' as const, reason: 'Too much for now' };
  expect(summarizeLendingState(refused, { userEntityId: BORROWER, tokenId: 1 }).requests).toEqual([answer]);
  expect(summarizeLendingState(refused, { userEntityId: BANK, tokenId: 1 })).not.toHaveProperty('requests');
  expect(() => handleLendingPolicy(createEntityFrameCandidateState(refused), {
    type: 'lendingRefuse', data: { borrowerEntityId: BORROWER, requestId, reason: 'Again' },
  })).toThrow(`LENDING_REQUEST_NOT_OPEN:${requestId}`);

  for (const [maxPrincipal, status] of [[2_499n, 'open'], [2_500n, 'approved']] as const) {
    const granted = handleLendingPolicy(createEntityFrameCandidateState(state), { type: 'lendingApprove', data: { ...facility, maxPrincipal } }).newState;
    expect([...granted.lending!.requests!.values()]).toEqual([{ ...waiting, status }]);
  }
  // All unpaid loans of a term share its cap, so a grant that leaves too little beside the running one answers nothing.
  const loan = {
    requestId: 'borrow-2222222222222222', loanId: 'running', hubEntityId: BANK, borrowerEntityId: BORROWER, tokenId: 1,
    principalAmount: 800n, accruedAt: 1, accruedInterest: 0n, interestRemainder: 0n, repaymentAmount: 816n, repaidAmount: 0n,
    interestBps: 200, termId: '1h' as const, termMs: 3_600_000, openedAt: 1, lateMs: 3_600_000, dueAt: 3_600_001, updatedAt: 1,
    status: 'active' as const,
  };
  const busy = { ...state, lending: { ...state.lending, loans: new Map([
    ['running', loan], ['paid', { ...loan, loanId: 'paid', status: 'repaid' as const }],
  ]) } };
  for (const [maxPrincipal, status] of [[3_299n, 'open'], [3_300n, 'approved']] as const) {
    const granted = handleLendingPolicy(createEntityFrameCandidateState(busy), { type: 'lendingApprove', data: { ...facility, maxPrincipal } }).newState;
    expect([...granted.lending!.requests!.values()]).toEqual([{ ...waiting, status }]);
  }
  // A grant after the refusal answers too: the newest word of the bank stands.
  const later = handleLendingPolicy(createEntityFrameCandidateState(refused), { type: 'lendingApprove', data: { ...facility, maxPrincipal: 2_500n } }).newState;
  expect([...later.lending!.requests!.values()]).toEqual([{ ...waiting, status: 'approved' }]);

  // Storage refuses a row under the key of another borrower.
  validateLendingPolicies({ ...refused.lending! });
  const moved = { ...refused.lending!, requests: new Map([[lendingRequestKey(BANK, 1, '1h'), answer]]) };
  expect(() => validateLendingPolicies(moved)).toThrow('LENDING_REQUEST_KEY_INVALID');
});
