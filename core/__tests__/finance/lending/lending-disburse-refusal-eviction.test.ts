import { describe, expect, test } from 'bun:test';
import { evictRefusedPendingFrame } from '../../../account/consensus/incoming/collision';
import { approvedLendingDraw, lendingFacilityKey, lendingTermsKey } from '../../../books/lend/policy';
import { applyRejectedLendingDraws } from '../../../entity/consensus/account/failed-proposal-followups';
import { entity, makeAccount } from '../../helpers/cross-j';
import type { EntityState } from '../../../entity/types';
import type { AccountTx } from '../../../types/account';

const HUB = entity('22');
const BORROWER = entity('11');
const LOAN_ID = 'loan-aaaa1111bbbb2222';
const REQUEST_ID = 'borrow-1111222233334444';

describe('lending_disburse refusal eviction & opening loan guard', () => {
  test('P0-2: evictRefusedPendingFrame removes lending_disburse and surfaces failedLendingDisbursements for Entity cleanup', () => {
    const account = makeAccount(BORROWER, HUB);
    const disburseTx: Extract<AccountTx, { type: 'lending_disburse' }> = {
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
        lateMs: 86_400_000,
      },
    };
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
