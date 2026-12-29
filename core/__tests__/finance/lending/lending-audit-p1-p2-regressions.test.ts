import { describe, expect, test } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { installCommittedAccountFrameHead } from '../../../account/consensus/frame/committed-envelope';
import { payeeRefusedLast } from '../../../account/consensus/held-forward';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { withdrawRefusedFrame } from '../../../account/consensus/incoming/refused-frame';
import { accountLendingRisk } from '../../../account/validation/lending-risk';
import { applyCommittedLendingFollowup } from '../../../books/lend/committed';
import { buildDefaultBankTermsTxs } from '../../../books/lend/default-terms';
import {
  approvedLendingDraw,
  lendingFacilityKey,
  lendingTermsKey,
  validateLendingPolicies,
} from '../../../books/lend/policy';
import { demandSavingsRenewals, recordRefusedLendingRates, RENEW_RETRY_BACKOFF_MS } from '../../../books/lend/renewals';
import { decodeLendingRequest, openLendingRequests } from '../../../books/lend/requests';
import {
  computeLendingInterest,
  ensureLendingState,
  getAccountOutCapacity,
  LENDING_TERM_MS,
  summarizeLendingState,
} from '../../../books/lend/state';
import { collectLendingWithdrawals } from '../../../books/lend/withdrawals';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import {
  assertLendingCovenant,
  lendingCovenantHash,
  lendingExitAmount,
  lendingMaximumAmount,
  LENDING_YEAR_MS,
} from '../../../protocol/dispute/lending-covenant';
import type { AccountReplica, AccountTx } from '../../../types/account';
import type { LendingBankTerms, LendingFacility, LendingLoan, LendingRequest, LendingSavings } from '../../../types/finance/lending';
import { createEmptyEnv } from '../../../runtime';
import { entity, getTestAccountForWrite, installJurisdictions, makeJurisdiction, makeState, putTestAccountDelta } from '../../helpers/cross-j';

const HUB = entity('22');
const USER = entity('11');
const POS_1 = 'lend-1111111111111111';
const POS_2 = 'lend-2222222222222222';
const REQ_1 = 'borrow-1111222233334444';
const REQ_2 = 'borrow-5555666677778888';

const setupBank = (now = 10_000) => {
  const j = makeJurisdiction('lend-audit', 31_337, 'dd', 'ee');
  const state = makeState(HUB, '0x' + '33'.repeat(20), j, USER);
  state.profile = { ...state.profile!, isHub: true };
  state.timestamp = now;
  const account = getTestAccountForWrite(state, USER);
  const lending = ensureLendingState(state);
  lending.terms = new Map();
  lending.facilities = new Map();
  lending.requests = new Map();
  return { j, state, account, lending };
};

const putTerms = (
  lending: ReturnType<typeof ensureLendingState>,
  domain: { chainId: number; depositoryAddress: string },
  overrides: Partial<LendingBankTerms> = {},
): LendingBankTerms => {
  const terms: LendingBankTerms = {
    chainId: domain.chainId,
    depositoryAddress: domain.depositoryAddress,
    tokenId: 1,
    termId: '1h',
    savingsInterestBps: 0,
    loanInterestBps: 1,
    loanLateMs: LENDING_TERM_MS['1h'],
    expiresAt: 100_000_000_000,
    ...overrides,
  };
  lending.terms!.set(lendingTermsKey(terms), terms);
  return terms;
};

const putFacility = (
  lending: ReturnType<typeof ensureLendingState>,
  domain: { chainId: number; depositoryAddress: string },
  overrides: Partial<LendingFacility> = {},
): LendingFacility => {
  const facility: LendingFacility = {
    borrowerEntityId: USER,
    chainId: domain.chainId,
    depositoryAddress: domain.depositoryAddress,
    jNonce: 0,
    tokenId: 1,
    termId: '1h',
    maxPrincipal: 100_000n,
    expiresAt: 100_000_000_000,
    ...overrides,
  };
  lending.facilities!.set(lendingFacilityKey(facility.borrowerEntityId, facility.tokenId, facility.termId), facility);
  return facility;
};

const makeValidSavings = (positionId = POS_1, overrides: Partial<LendingSavings> = {}): LendingSavings => ({
  positionId,
  hubEntityId: HUB,
  lenderEntityId: USER,
  tokenId: 1,
  principalAmount: 10_000n,
  interestBps: 300,
  termId: 'demand',
  termMs: LENDING_YEAR_MS,
  createdAt: 1_000,
  updatedAt: 1_000,
  status: 'open',
  ...overrides,
});

const makeValidLoan = (loanId = 'loan-aaaa1111bbbb2222', overrides: Partial<LendingLoan> = {}): LendingLoan => ({
  requestId: REQ_1,
  loanId,
  hubEntityId: HUB,
  borrowerEntityId: USER,
  tokenId: 1,
  principalAmount: 10_000n,
  accruedAt: 1_000,
  accruedInterest: 0n,
  interestRemainder: 0n,
  repaymentAmount: 10_001n,
  repaidAmount: 0n,
  interestBps: 1,
  termId: '1h',
  termMs: LENDING_TERM_MS['1h'],
  openedAt: 1_000,
  lateMs: LENDING_TERM_MS['1h'],
  dueAt: 1_000 + LENDING_TERM_MS['1h'],
  updatedAt: 1_000,
  status: 'active',
  ...overrides,
});

const fundDemand = async (
  account: AccountReplica,
  positionId: string,
  amount: bigint,
  interestBps = 500,
  timestamp = 1_000,
): Promise<void> => {
  const res = await applyAccountTxToMutableReplica(
    account,
    {
      type: 'lending_fund',
      data: {
        positionId,
        lenderEntityId: USER,
        hubEntityId: HUB,
        tokenId: 1,
        amount,
        termId: 'demand',
        interestBps,
      },
    },
    true,
    timestamp,
  );
  expect(res.ok).toBe(true);
};

describe('Wave 5B lending audit P1/P2/P3 regressions', () => {
  test('P1-1: approvedLendingDraw rejects UINT256_MAX repayment overflow and clock overflow before persisting opening loan', () => {
    const { state, account, lending } = setupBank(10_000);
    const domain = account.state.domain;
    putTerms(lending, domain, { termId: '1m', loanInterestBps: 60, loanLateMs: LENDING_TERM_MS['1m'] });
    putFacility(lending, domain, { termId: '1m', maxPrincipal: UINT256_MAX });

    const overflowingTx: Extract<AccountTx, { type: 'lending_borrow_request' }> = {
      type: 'lending_borrow_request',
      data: {
        requestId: REQ_1,
        hubEntityId: HUB,
        borrowerEntityId: USER,
        tokenId: 1,
        amount: UINT256_MAX - 1_000n,
        termId: '1m',
        maxInterestBps: 60,
        maxLateMs: LENDING_TERM_MS['1m'],
        expiresAt: 100_000_000_000,
      },
    };
    const draw = approvedLendingDraw(state, account, USER, overflowingTx.data, 10_000);
    expect(draw).toEqual({ ok: false, reason: 'loan exceeds maximum protocol bounds' });

    const out: never[] = [];
    applyCommittedLendingFollowup(
      state,
      USER,
      overflowingTx,
      { height: 1, timestamp: 10_000, jHeight: 0, accountTxs: [overflowingTx], prevFrameHash: '0x00', accountStateRoot: '0x00', stateHash: '0x00' },
      true,
      out,
    );
    expect(lending.loans.size).toBe(0);
    expect(lending.requests!.size).toBe(0);
    expect(out).toEqual([]);
    expect(() => validateLendingPolicies(lending as unknown as Record<string, unknown>)).not.toThrow();

    // Clock overflow near MAX_SAFE_INTEGER also rejected cleanly (terms/facility unexpired).
    const lateNow = Number.MAX_SAFE_INTEGER - 1_000;
    putTerms(lending, domain, { termId: '1m', loanInterestBps: 60, loanLateMs: LENDING_TERM_MS['1m'], expiresAt: Number.MAX_SAFE_INTEGER });
    putFacility(lending, domain, { termId: '1m', maxPrincipal: UINT256_MAX, expiresAt: Number.MAX_SAFE_INTEGER });
    const clockDraw = approvedLendingDraw(state, account, USER, { ...overflowingTx.data, amount: 10_000n, expiresAt: Number.MAX_SAFE_INTEGER }, lateNow);
    expect(clockDraw).toEqual({ ok: false, reason: 'loan exceeds maximum protocol bounds' });

    // Without ANY facility, overflowing draw is still rejected before creating an 'open' request.
    lending.facilities!.clear();
    const noFacOverflow: Extract<AccountTx, { type: 'lending_borrow_request' }> = {
      ...overflowingTx,
      data: { ...overflowingTx.data, requestId: REQ_2, expiresAt: Number.MAX_SAFE_INTEGER },
    };
    applyCommittedLendingFollowup(
      state,
      USER,
      noFacOverflow,
      { height: 2, timestamp: 10_000, jHeight: 0, accountTxs: [noFacOverflow], prevFrameHash: '0x00', accountStateRoot: '0x00', stateHash: '0x00' },
      true,
      [],
    );
    expect(lending.requests!.size).toBe(0);
  });

  test('P1-2: dust zero-interest loans are declined with borrower-visible refusal; minimum interest threshold succeeds', () => {
    const { state, account, lending } = setupBank(10_000);
    const domain = account.state.domain;
    putTerms(lending, domain, { termId: '1h', loanInterestBps: 1, loanLateMs: LENDING_TERM_MS['1h'] });
    putFacility(lending, domain, { termId: '1h', maxPrincipal: 100_000n });

    const dustTx: Extract<AccountTx, { type: 'lending_borrow_request' }> = {
      type: 'lending_borrow_request',
      data: {
        requestId: REQ_1,
        hubEntityId: HUB,
        borrowerEntityId: USER,
        tokenId: 1,
        amount: 9_999n,
        termId: '1h',
        maxInterestBps: 1,
        maxLateMs: LENDING_TERM_MS['1h'],
        expiresAt: 100_000_000_000,
      },
    };
    const out: never[] = [];
    applyCommittedLendingFollowup(
      state,
      USER,
      dustTx,
      { height: 1, timestamp: 10_000, jHeight: 0, accountTxs: [dustTx], prevFrameHash: '0x00', accountStateRoot: '0x00', stateHash: '0x00' },
      true,
      out,
    );
    expect(lending.loans.size).toBe(0);
    expect(out).toEqual([]);
    const recorded = lending.requests!.get(`${USER}:1:1h`);
    expect(recorded?.status).toBe('refused');
    expect(recorded?.reason).toBe('loan amount below minimum interest threshold');

    const okDraw = approvedLendingDraw(state, account, USER, { ...dustTx.data, requestId: REQ_2, amount: 10_000n }, 10_000);
    expect(okDraw.ok).toBe(true);

    // Without ANY facility, dust draw is still refused (never parked as 'open' for bank approval).
    lending.facilities!.clear();
    lending.requests!.clear();
    applyCommittedLendingFollowup(
      state,
      USER,
      dustTx,
      { height: 2, timestamp: 10_000, jHeight: 0, accountTxs: [dustTx], prevFrameHash: '0x00', accountStateRoot: '0x00', stateHash: '0x00' },
      true,
      [],
    );
    expect(lending.requests!.get(`${USER}:1:1h`)?.status).toBe('refused');
    expect(lending.requests!.get(`${USER}:1:1h`)?.reason).toBe('loan amount below minimum interest threshold');
  });

  test('the wallet quotes term savings and outstanding loans at the later committed clock', () => {
    const { state, account, lending } = setupBank();
    const termMs = LENDING_TERM_MS['1h'];
    const loan = makeValidLoan();
    lending.loans.set(loan.loanId, loan);
    lending.savings.set(POS_1, makeValidSavings(POS_1, { termId: '1h', termMs }));
    lending.savings.set(POS_2, makeValidSavings(POS_2, {
      termId: '1h', termMs, status: 'queued', closeOrder: 1, updatedAt: loan.dueAt - 1,
    }));

    for (const accountAhead of [true, false]) {
      state.timestamp = accountAhead ? loan.dueAt - 1 : loan.dueAt;
      account.currentFrame = { ...account.currentFrame, timestamp: accountAhead ? loan.dueAt : loan.dueAt - 1 };
      const summary = summarizeLendingState(state, { userEntityId: USER, tokenId: 1 });
      expect(summary.savings.find(row => row.positionId === POS_1)).toMatchObject({ matured: true, closeAmount: 10_300n });
      // A fixed-term withdrawal signed before maturity keeps its original quote.
      expect(summary.savings.find(row => row.positionId === POS_2)?.closeAmount).toBe(10_000n);
      expect(summary.loans[0]?.repaymentAmount).toBe(10_001n);
    }

    loan.status = 'defaulted';
    account.currentFrame = { ...account.currentFrame, timestamp: loan.dueAt + loan.lateMs };
    expect(summarizeLendingState(state).loans[0]?.repaymentAmount).toBe(10_002n);
  });

  test('P2-3: collectLendingWithdrawals and demandSavingsRenewals quote at effectiveNow when account clock is ahead', async () => {
    const baseTime = 10_000;
    const skewedTime = baseTime + LENDING_YEAR_MS / 2;
    const { state, account, lending } = setupBank(baseTime);
    putTestAccountDelta(account, { ...account.state.deltas.get(1)!, collateral: 100_000_000n, ondelta: 100_000_000n, leftCreditLimit: 100_000_000n, rightCreditLimit: 100_000_000n });

    // Fund P1 (large demand, 500 bps) and P2 (small demand, 0 bps) so effectiveNow makes P1 exceed outCapacity while P2 fits.
    await fundDemand(account, POS_1, 10_000_000n, 500, baseTime);
    await fundDemand(account, POS_2, 100_000n, 0, baseTime);
    lending.savings.set(POS_1, makeValidSavings(POS_1, { principalAmount: 10_000_000n, interestBps: 500, createdAt: baseTime, updatedAt: baseTime, status: 'queued', closeOrder: 1 }));
    lending.savings.set(POS_2, makeValidSavings(POS_2, { principalAmount: 100_000n, interestBps: 0, createdAt: baseTime, updatedAt: baseTime, status: 'queued', closeOrder: 2 }));

    const claim1 = account.state.subcontracts!.get(POS_1)!;
    assertLendingCovenant(claim1);
    const quoteAtState = lendingExitAmount(claim1, baseTime);
    const quoteAtSkew = lendingExitAmount(claim1, skewedTime);
    expect(quoteAtSkew).toBeGreaterThan(quoteAtState);

    // Hub is RIGHT; set Hub's outCapacity strictly between quoteAtState and quoteAtSkew.
    const delta = account.state.deltas.get(1)!;
    putTestAccountDelta(account, {
      ...delta,
      collateral: 0n,
      ondelta: 0n,
      offdelta: -(quoteAtState + 50_000n),
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
    });
    const outCapacity = getAccountOutCapacity(account.state, HUB, 1);
    expect(outCapacity).toBeGreaterThan(quoteAtState);
    expect(outCapacity).toBeLessThan(quoteAtSkew);
    account.currentFrame = { ...account.currentFrame, timestamp: skewedTime };
    state.timestamp = baseTime;

    const summary = summarizeLendingState(state, { userEntityId: USER, tokenId: 1 });
    expect(summary.savings.find(row => row.positionId === POS_1)?.closeAmount).toBe(quoteAtSkew);
    const withdrawals = collectLendingWithdrawals(state);
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]!.tx).toMatchObject({ type: 'lending_close_payout', data: { positionId: POS_2 } });

    // Renewals: skip when state.timestamp < terms.expiresAt <= account.currentFrame.timestamp.
    lending.savings.get(POS_1)!.status = 'open';
    delete lending.savings.get(POS_1)!.closeOrder;
    putTerms(lending, account.state.domain, {
      termId: 'demand',
      savingsInterestBps: 600,
      loanInterestBps: 0,
      loanLateMs: 0,
      expiresAt: baseTime + 60_000,
    });
    expect(demandSavingsRenewals(state)).toEqual([]);

    // With non-expired terms, quote extra coupon capacity strictly at effectiveNow.
    putTerms(lending, account.state.domain, {
      termId: 'demand',
      savingsInterestBps: 600,
      loanInterestBps: 0,
      loanLateMs: 0,
      expiresAt: skewedTime + LENDING_YEAR_MS * 2,
    });
    const extraAtState = 10_000_000n * 100n / 10_000n;
    const extraAtSkew = lendingExitAmount(claim1, skewedTime) - claim1.principal + (10_000_000n * 600n / 10_000n) - (lendingMaximumAmount(claim1) - claim1.principal);
    expect(extraAtSkew).toBeGreaterThan(extraAtState);
    const claim2 = account.state.subcontracts!.get(POS_2)!;
    assertLendingCovenant(claim2);
    const reservedMax = lendingMaximumAmount(claim1) + lendingMaximumAmount(claim2);
    // Size Hub's coupon capacity so extra fits at state.timestamp but NOT at effectiveNow.
    putTestAccountDelta(account, {
      ...account.state.deltas.get(1)!,
      collateral: 0n,
      ondelta: 0n,
      offdelta: -(reservedMax + extraAtState + 1n),
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
    });
    const tightCap = accountLendingRisk(account).get(1)!.rightCouponCapacity;
    expect(tightCap).toBeGreaterThan(extraAtState);
    expect(tightCap).toBeLessThan(extraAtSkew);
    expect(demandSavingsRenewals(state)).toEqual([]);

    putTestAccountDelta(account, {
      ...account.state.deltas.get(1)!,
      offdelta: -(reservedMax + extraAtSkew + 100_000n),
    });
    expect(demandSavingsRenewals(state)).toHaveLength(1);
  });

  test('P2-4: lending_close_request strips rolled-back lending_rate and second refusal evicts lending_rate', async () => {
    const { j, state, account, lending } = setupBank(10_000);
    putTestAccountDelta(account, { ...account.state.deltas.get(1)!, collateral: 50_000n, ondelta: 50_000n, leftCreditLimit: 50_000n, rightCreditLimit: 50_000n });
    await fundDemand(account, POS_1, 10_000n, 300, 1_000);
    await fundDemand(account, POS_2, 10_000n, 0, 1_000);
    lending.savings.set(POS_1, makeValidSavings(POS_1, { principalAmount: 10_000n, interestBps: 300 }));
    lending.savings.set(POS_2, makeValidSavings(POS_2, { principalAmount: 10_000n, interestBps: 0 }));

    const claim1 = account.state.subcontracts!.get(POS_1)!;
    assertLendingCovenant(claim1);
    const rateTx: AccountTx = {
      type: 'lending_rate',
      data: {
        positionId: POS_1,
        hubEntityId: HUB,
        lenderEntityId: USER,
        tokenId: 1,
        claimHash: lendingCovenantHash(claim1),
        interestBps: 50,
      },
    };
    const unrelatedTx: AccountTx = {
      type: 'direct_payment',
      data: { fromEntityId: HUB, toEntityId: USER, tokenId: 1, amount: 1n, deliveryMode: 'direct', route: [HUB, USER] },
    };
    account.mempool = [rateTx, unrelatedTx];

    const closeTx: Extract<AccountTx, { type: 'lending_close_request' }> = {
      type: 'lending_close_request',
      data: { positionId: POS_2, hubEntityId: HUB, lenderEntityId: USER },
    };
    const closeFrame = { height: 2, timestamp: 10_000, jHeight: 0, accountTxs: [closeTx], prevFrameHash: '0x00', accountStateRoot: '0x00', stateHash: '0x00' };
    // Prune at the Account commit boundary so inline, resident worker, and replay match.
    installCommittedAccountFrameHead(account, closeFrame);
    expect(account.mempool).toEqual([unrelatedTx]);

    // Repeated close_request also prunes any newly queued lending_rate.
    account.mempool = [rateTx];
    installCommittedAccountFrameHead(account, { ...closeFrame, height: 3 });
    expect(account.mempool).toEqual([]);

    applyCommittedLendingFollowup(state, USER, closeTx, closeFrame, true, []);
    const withdrawals = collectLendingWithdrawals(state);
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0]!.tx).toMatchObject({ type: 'lending_close_payout', data: { positionId: POS_2 } });

    // Second confirmed peer refusal of lending_rate evicts it instead of pinning it back to mempool.
    account.proofHeader = { fromEntity: HUB, toEntity: USER, nextProofNonce: 3 };
    const domain = account.state.domain;
    const env = createEmptyEnv('lending-rate-refusal');
    installJurisdictions(env, j);
    const context = createAccountConsensusContext(env);
    const session = (entityTimestamp: number) => ({
      context,
      account,
      securityContext: { entityTimestamp, finalizedJHeight: 0, owningEntityIsHub: true, verifyHanko: context.verifyHanko },
      events: [],
    });
    const proofBody = buildAccountProofBodyFromJurisdictions(context, account);
    const refusal = (hash: string, nonce: number) => ({
      hash,
      proofBodyHash: proofBody.proofBodyHash,
      nonce,
      proposerIsLeft: false,
      hanko: '0x' + '11'.repeat(65),
    });

    account.pendingFrame = { ...closeFrame, height: 4, timestamp: 100_000, accountTxs: [rateTx], stateHash: '0x01' };
    account.currentDisputeProofNonce = 1;
    const first = withdrawRefusedFrame(session(101_000), refusal('0x' + 'aa'.repeat(32), 2), true);
    expect(first?.pendingFrameWithdrawn).toBe(true);
    expect(first?.refusedTransactions).toBeUndefined();
    expect(account.mempool).toEqual([rateTx]);
    expect(account.lastRollbackFrameHash).toBe('0x' + 'aa'.repeat(32));

    account.pendingFrame = { ...closeFrame, height: 4, timestamp: 102_000, accountTxs: [rateTx], stateHash: '0x02' };
    account.mempool = [];
    account.currentDisputeProofNonce = 3;
    const second = withdrawRefusedFrame(session(103_000), refusal('0x' + 'bb'.repeat(32), 4), false);
    expect(second?.pendingFrameWithdrawn).toBe(true);
    expect(account.pendingFrame).toBeUndefined();
    expect(account.mempool).toEqual([]);

    // Post-eviction: refused lending_rate records backoff on open demand savings only,
    // shares that Account-level backoff across sibling open demand positions, and
    // resumes automatically after RENEW_RETRY_BACKOFF_MS without a hash resync.
    const POS_3 = 'lend-3333333333333333';
    putTestAccountDelta(account, {
      ...account.state.deltas.get(1)!,
      collateral: 100_000n,
      ondelta: 100_000n,
      leftCreditLimit: 100_000n,
      rightCreditLimit: 100_000n,
    });
    await fundDemand(account, POS_3, 10_000n, 0, 1_000);
    lending.savings.set(POS_3, makeValidSavings(POS_3, { principalAmount: 10_000n, interestBps: 0, updatedAt: 1_000 }));
    const queuedUpdatedAtBefore = lending.savings.get(POS_2)!.updatedAt;
    expect(lending.savings.get(POS_2)!.status).toBe('queued');

    const refusedAt = 5_000_000;
    state.timestamp = refusedAt;
    const refused = second?.refusedTransactions ?? [];
    expect(refused).toEqual([{ tx: rateTx, reason: 'ACCOUNT_CREDIT_POLICY_PEER_REFUSED' }]);
    const queuedRateTx: AccountTx = {
      type: 'lending_rate',
      data: { ...rateTx.data, positionId: POS_2 },
    };
    recordRefusedLendingRates(state, [
      ...refused,
      { tx: queuedRateTx, reason: 'ACCOUNT_CREDIT_POLICY_PEER_REFUSED' },
    ]);
    expect(lending.savings.get(POS_1)!.updatedAt).toBe(refusedAt);
    expect(lending.savings.get(POS_2)!.updatedAt).toBe(queuedUpdatedAtBefore);
    expect(lending.savings.get(POS_3)!.updatedAt).toBe(1_000);

    putTerms(lending, domain, { termId: 'demand', savingsInterestBps: 50, loanInterestBps: 0, loanLateMs: 0, expiresAt: 100_000_000_000 });
    account.currentDisputeProofBodyHash = '0x' + '22'.repeat(32);
    expect(payeeRefusedLast(account)).toBe(true);
    expect(demandSavingsRenewals(state).filter(w => w.triggerAt <= state.timestamp)).toEqual([]);
    const scheduled = demandSavingsRenewals(state);
    expect(scheduled).toHaveLength(2);
    expect(scheduled.map(w => w.triggerAt)).toEqual([
      refusedAt + RENEW_RETRY_BACKOFF_MS,
      refusedAt + RENEW_RETRY_BACKOFF_MS,
    ]);

    // Advance past backoff WITHOUT touching proof-body hashes; updated bank terms emit fresh lending_rate.
    state.timestamp = refusedAt + RENEW_RETRY_BACKOFF_MS;
    putTerms(lending, domain, { termId: 'demand', savingsInterestBps: 75, loanInterestBps: 0, loanLateMs: 0, expiresAt: 100_000_000_000 });
    expect(payeeRefusedLast(account)).toBe(true);
    const resumed = demandSavingsRenewals(state).filter(w => w.triggerAt <= state.timestamp);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.tx).toMatchObject({ type: 'lending_rate', data: { positionId: POS_1, interestBps: 75 } });
  });

  test('P2-5: validateLendingPolicies and decodeLendingRequest reject corrupted open savings, loans, and refusal reasons', () => {
    const validBook = () => ({
      savings: new Map([[POS_1, makeValidSavings()]]),
      loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan()]]),
    });
    expect(() => validateLendingPolicies(validBook() as unknown as Record<string, unknown>)).not.toThrow();

    const badSavingsCases: Array<[string, Record<string, unknown>]> = [
      ['wrong map key', { savings: new Map([['other', makeValidSavings()]]), loans: new Map() }],
      ['zero principal', { savings: new Map([[POS_1, makeValidSavings(POS_1, { principalAmount: 0n })]]), loans: new Map() }],
      ['bps > 10000', { savings: new Map([[POS_1, makeValidSavings(POS_1, { interestBps: 20_000 })]]), loans: new Map() }],
      ['wrong termMs', { savings: new Map([[POS_1, makeValidSavings(POS_1, { termMs: 123 })]]), loans: new Map() }],
      ['NaN createdAt', { savings: new Map([[POS_1, makeValidSavings(POS_1, { createdAt: Number.NaN })]]), loans: new Map() }],
      ['invalid status', { savings: new Map([[POS_1, makeValidSavings(POS_1, { status: 'bogus' as never })]]), loans: new Map() }],
      ['savings overflow', { savings: new Map([[POS_1, makeValidSavings(POS_1, { principalAmount: UINT256_MAX, interestBps: 100 })]]), loans: new Map() }],
    ];
    for (const [label, book] of badSavingsCases) {
      expect(() => validateLendingPolicies(book), label).toThrow();
    }

    const badLoanCases: Array<[string, Record<string, unknown>]> = [
      ['wrong map key', { savings: new Map(), loans: new Map([['other', makeValidLoan()]]) }],
      ['closing status', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { status: 'closing' as never })]]) }],
      ['wrong dueAt', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { dueAt: 1 })]]) }],
      ['negative repaidAmount', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { repaidAmount: -1n })]]) }],
      ['demand loan', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { termId: 'demand', termMs: LENDING_YEAR_MS })]]) }],
      ['active zero principal', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { status: 'active', principalAmount: 0n })]]) }],
      ['disputed zero principal', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { status: 'disputed', principalAmount: 0n })]]) }],
      ['repaid nonzero principal', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { status: 'repaid', principalAmount: 1n })]]) }],
      ['repaid nonzero interest', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { status: 'repaid', principalAmount: 0n, accruedInterest: 1n })]]) }],
      ['repaid repayment > repaid', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { status: 'repaid', principalAmount: 0n, accruedInterest: 0n, interestRemainder: 0n, repaidAmount: 10n, repaymentAmount: 11n })]]) }],
      ['repayment < repaid', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { repaidAmount: 10n, repaymentAmount: 9n })]]) }],
      ['repayment > UINT256_MAX', { savings: new Map(), loans: new Map([['loan-aaaa1111bbbb2222', makeValidLoan('loan-aaaa1111bbbb2222', { repaymentAmount: UINT256_MAX + 1n })]]) }],
    ];
    for (const [label, book] of badLoanCases) {
      expect(() => validateLendingPolicies(book), label).toThrow();
    }

    const baseReq: LendingRequest = {
      requestId: REQ_1,
      borrowerEntityId: USER,
      tokenId: 1,
      termId: '1h',
      amount: 10_000n,
      createdAt: 1_000,
      status: 'refused',
      reason: 'denied',
    };
    expect(() => decodeLendingRequest(baseReq)).not.toThrow();
    expect(() => decodeLendingRequest({ ...baseReq, reason: '   ' })).toThrow('LENDING_REFUSAL_REASON_INVALID');
    expect(() => decodeLendingRequest({ ...baseReq, reason: 'x'.repeat(281) })).toThrow('LENDING_REFUSAL_REASON_INVALID');
  });

  test('P3: computeLendingInterest bounds, deterministic sorting, case-insensitive requestId, and default-terms guards', () => {
    expect(() => computeLendingInterest(10_000n, -1)).toThrow('LENDING_INVALID_INTEREST_BPS');
    expect(() => computeLendingInterest(10_000n, 10_001)).toThrow('LENDING_INVALID_INTEREST_BPS');

    const reqA: LendingRequest = { requestId: REQ_1, borrowerEntityId: USER, tokenId: 1, termId: '1h', amount: 10_000n, createdAt: 5_000, status: 'open', reason: '' };
    const reqB: LendingRequest = { requestId: REQ_2, borrowerEntityId: USER, tokenId: 2, termId: '1h', amount: 10_000n, createdAt: 5_000, status: 'open', reason: '' };
    const order1 = openLendingRequests({ savings: new Map(), loans: new Map(), requests: new Map([['a', reqA], ['b', reqB]]) });
    const order2 = openLendingRequests({ savings: new Map(), loans: new Map(), requests: new Map([['b', reqB], ['a', reqA]]) });
    expect(order1.map(r => r.requestId)).toEqual([REQ_1, REQ_2]);
    expect(order2.map(r => r.requestId)).toEqual([REQ_1, REQ_2]);

    const { state, lending } = setupBank(10_000);
    const t2 = { chainId: 31_337, depositoryAddress: '0x' + 'dd'.repeat(20), tokenId: 2, termId: '1h' as const, savingsInterestBps: 0, loanInterestBps: 1, loanLateMs: LENDING_TERM_MS['1h'], expiresAt: 100_000 };
    const t1 = { ...t2, tokenId: 1 };
    lending.terms!.set(lendingTermsKey(t2), t2);
    lending.terms!.set(lendingTermsKey(t1), t1);
    lending.requests!.set('r2', reqB);
    lending.requests!.set('r1', reqA);
    const loan = makeValidLoan();
    lending.loans.set(loan.loanId, loan);
    const summary = summarizeLendingState(state, { userEntityId: USER, requestId: loan.requestId.toUpperCase() });
    expect(summary.requestStatus).toBe('active');
    expect(summary.terms.map(t => t.tokenId)).toEqual([1, 2]);
    expect(summary.requests!.map(r => r.requestId)).toEqual([REQ_1, REQ_2]);

    // buildDefaultBankTermsTxs deduplicates tokenIds and rejects clock overflow / invalid tokenId.
    const txs = buildDefaultBankTermsTxs({ chainId: 31_337, depositoryAddress: '0x' + 'dd'.repeat(20) }, [1, 1, 2], 10_000);
    expect(txs).toHaveLength(8);
    expect(() => buildDefaultBankTermsTxs({ chainId: 31_337, depositoryAddress: '0x' + 'dd'.repeat(20) }, [0], 10_000)).toThrow('DEFAULT_BANK_TERMS_TOKEN_INVALID');
    expect(() => buildDefaultBankTermsTxs({ chainId: 31_337, depositoryAddress: '0x' + 'dd'.repeat(20) }, [1], Number.MAX_SAFE_INTEGER)).toThrow('DEFAULT_BANK_TERMS_CLOCK_OVERFLOW');
  });
});
