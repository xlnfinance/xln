import { describe, expect, test } from 'bun:test';
import { evictRefusedPendingFrame } from '../../../account/consensus/incoming/collision';
import { withdrawRefusedFrame } from '../../../account/consensus/incoming/refused-frame';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { approvedLendingDraw, lendingFacilityKey, lendingTermsKey } from '../../../books/lend/policy';
import { applyRejectedLendingDraws } from '../../../entity/consensus/account/failed-proposal-followups';
import { entity, makeAccount } from '../../helpers/cross-j';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { createEmptyEnv } from '../../../runtime';
import type { EntityState } from '../../../entity/types';
import type { AccountTx } from '../../../types/account';

const HUB = entity('22');
const BORROWER = entity('11');
const LOAN_ID = 'loan-aaaa1111bbbb2222';
const REQUEST_ID = 'borrow-1111222233334444';

const makeDisburseTx = (expiresAt = 500_000): Extract<AccountTx, { type: 'lending_disburse' }> => ({
  type: 'lending_disburse',
  data: {
    loanId: LOAN_ID,
    requestId: REQUEST_ID,
    hubEntityId: HUB,
    borrowerEntityId: BORROWER,
    tokenId: 1,
    amount: 500n,
    termId: '1d',
    interestBps: 50,
    maxInterestBps: 100,
    lateMs: 86_400_000,
    maxLateMs: 86_400_000,
    expiresAt,
  },
});

describe('lending_disburse refusal eviction & opening loan guard', () => {
  test('P0-2: evictRefusedPendingFrame removes lending_disburse and surfaces failedLendingDisbursements for Entity cleanup', () => {
    const account = makeAccount(BORROWER, HUB);
    const disburseTx = makeDisburseTx();
    account.pendingFrame = {
      height: 2,
      timestamp: 1_000,
      accountTxs: [disburseTx],
      prevFrameHash: '0x00',
      accountStateRoot: '0x00',
      stateHash: '0x00',
    };
    account.mempool = [];

    const evicted = evictRefusedPendingFrame(account, [], 'ACCOUNT_CREDIT_POLICY_PEER_REFUSED');
    expect(evicted.failedLendingDisbursements).toEqual([disburseTx.data]);
    expect(account.pendingFrame).toBeUndefined();
    expect(account.mempool).toEqual([]);

    const loans = new Map([
      [
        LOAN_ID,
        {
          loanId: LOAN_ID,
          requestId: REQUEST_ID,
          hubEntityId: HUB,
          borrowerEntityId: BORROWER,
          tokenId: 1,
          termId: '1d' as const,
          principalAmount: 500n,
          status: 'opening' as const,
          dueAt: 87_400_000,
        },
      ],
    ]);
    const state = {
      entityId: HUB,
      lending: { loans },
    } as unknown as EntityState;

    applyRejectedLendingDraws(state, account, evicted.failedLendingDisbursements);
    expect(loans.has(LOAN_ID)).toBe(false);
  });

  test('R2 A2.2: second standalone refusal of lending_disburse evicts immediately even within REFUSED_FRAME_MIN_AGE_MS', () => {
    const account = makeAccount(BORROWER, HUB);
    account.proofHeader = { fromEntity: HUB, toEntity: BORROWER, nextProofNonce: 3 };
    const domain = account.state.domain;
    const jurisdictions = {
      jReplicas: new Map([
        [
          'test',
          {
            chainId: domain.chainId,
            contracts: {
              depository: domain.depositoryAddress,
              entityRegistry: '0x' + '97'.repeat(20),
              account: '0x' + '98'.repeat(20),
              clauseEvaluator: '0x' + '99'.repeat(20),
            },
          },
        ],
      ]),
    } as unknown as Parameters<typeof buildAccountProofBodyFromJurisdictions>[0];
    const disburseTx = makeDisburseTx(10_000);
    const proofBody = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
    const makeRefusal = (hash: string, nonce: number) => ({
      hash,
      proofBodyHash: proofBody.proofBodyHash,
      nonce,
      proposerIsLeft: false,
      hanko: '0x' + '11'.repeat(65),
    });

    const context = { ...createAccountConsensusContext(createEmptyEnv('disburse-refusal')), ...jurisdictions };
    const session = (entityTimestamp: number) => ({
      context,
      account,
      securityContext: { entityTimestamp, finalizedJHeight: 0, owningEntityIsHub: true, verifyHanko: context.verifyHanko },
      events: [],
    });

    // Attempt 1: first refusal rolls back pending frame and records lastRollbackFrameHash.
    account.pendingFrame = {
      height: 2,
      timestamp: 100_000,
      accountTxs: [disburseTx],
      prevFrameHash: '0x00',
      accountStateRoot: '0x00',
      stateHash: '0x01',
    };
    account.currentDisputeProofNonce = 1;
    const first = withdrawRefusedFrame(
      session(101_000),
      makeRefusal('0x' + 'aa'.repeat(32), 2),
      true,
    );
    expect(first?.pendingFrameWithdrawn).toBe(true);
    expect(first?.failedLendingDisbursements).toBeUndefined();
    expect(account.lastRollbackFrameHash).toBe('0x' + 'aa'.repeat(32));

    // Attempt 2: retried frame receives second standalone refusal only 1s later (< 10s REFUSED_FRAME_MIN_AGE_MS).
    account.pendingFrame = {
      height: 2,
      timestamp: 102_000,
      accountTxs: [disburseTx],
      prevFrameHash: '0x00',
      accountStateRoot: '0x00',
      stateHash: '0x02',
    };
    account.currentDisputeProofNonce = 3;
    const second = withdrawRefusedFrame(
      session(103_000),
      makeRefusal('0x' + 'bb'.repeat(32), 4),
      false,
    );
    expect(second?.pendingFrameWithdrawn).toBe(true);
    expect(second?.failedLendingDisbursements).toEqual([disburseTx.data]);
    expect(account.pendingFrame).toBeUndefined();
  });

  test('unacked opening loan past dueAt does not blacklist borrower on another term/token', () => {
    const account = makeAccount(BORROWER, HUB);
    const domain = account.state.domain;
    const now = 200_000_000;
    const state = {
      entityId: HUB,
      lending: {
        terms: new Map([
          [
            lendingTermsKey({ ...domain, tokenId: 1, termId: '1d' }),
            {
              tokenId: 1,
              termId: '1d',
              savingsInterestBps: 10,
              loanInterestBps: 50,
              loanLateMs: 86_400_000,
              expiresAt: now + 60_000,
            },
          ],
          [
            lendingTermsKey({ ...domain, tokenId: 2, termId: '1d' }),
            {
              tokenId: 2,
              termId: '1d',
              savingsInterestBps: 10,
              loanInterestBps: 50,
              loanLateMs: 86_400_000,
              expiresAt: now + 60_000,
            },
          ],
        ]),
        facilities: new Map([
          [
            lendingFacilityKey(BORROWER, 2, '1d'),
            {
              borrowerEntityId: BORROWER,
              tokenId: 2,
              termId: '1d',
              maxPrincipal: 1_000n,
              expiresAt: now + 60_000,
              chainId: domain.chainId,
              depositoryAddress: domain.depositoryAddress,
              jNonce: account.state.jNonce,
            },
          ],
        ]),
        savings: new Map(),
        loans: new Map([
          [
            LOAN_ID,
            {
              loanId: LOAN_ID,
              requestId: REQUEST_ID,
              hubEntityId: HUB,
              borrowerEntityId: BORROWER,
              tokenId: 1,
              termId: '1d',
              principalAmount: 500n,
              status: 'opening',
              dueAt: now - 10_000,
            },
          ],
        ]),
      },
    } as unknown as EntityState;

    const verdict = approvedLendingDraw(
      state,
      account,
      BORROWER,
      {
        requestId: 'borrow-9999888877776666',
        hubEntityId: HUB,
        borrowerEntityId: BORROWER,
        tokenId: 2,
        amount: 200n,
        termId: '1d',
        maxInterestBps: 100,
        maxLateMs: 86_400_000,
        expiresAt: now + 10_000,
      },
      now,
    );
    expect(verdict.ok).toBe(true);
  });
});
