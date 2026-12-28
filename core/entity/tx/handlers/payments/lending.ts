import { refuse } from '../../processing/failures';
import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { queueAccountTx } from '../../processing/results';
import type { EntityState } from '../../../types';
import { normalizeInterestBps, normalizeLendingTerm } from '../../../../books/lend/state';
import { addMessage } from '../../../frame-events';
import { assertLendingCovenant, lendingCovenantHash } from '../../../../protocol/dispute/lending-covenant';
import { normalizeEntityRef } from '../../../../support/boundary-guards';
import type { EntityTxHandler } from '../../apply';

const INTENT_ID_RE = /^(?:lend|borrow|loan)-[0-9a-f]{16}$/;

const requireIntentId = (value: string, prefix: 'lend' | 'borrow' | 'loan'): void => {
  const id = normalizeEntityRef(value);
  if (!INTENT_ID_RE.test(id) || !id.startsWith(`${prefix}-`)) {
    throw refuse('LENDING_INTENT_ID_INVALID', value);
  }
};

const requirePositiveAmount = (amount: bigint, context: string): void => {
  if (amount <= 0n) {
    throw rejectFailure('LENDING_AMOUNT_INVALID', `${context}_AMOUNT_MUST_BE_POSITIVE`);
  }
};

const requireHubAccount = (state: EntityState, hubEntityId: string) => {
  const hub = normalizeEntityRef(hubEntityId);
  const account = state.accounts.get(hub);
  if (!hub || !account) {
    throw refuse('LENDING_HUB_ACCOUNT_MISSING', hub || 'missing');
  }
  return { hubEntityId: hub, account };
};

export const handleLendingOfferEntityTx: EntityTxHandler<'lendingOffer'> = (newState, { data }) => {
  const { hubEntityId, account } = requireHubAccount(newState, data.hubEntityId);
  requireIntentId(data.positionId, 'lend');
  requirePositiveAmount(data.amount, 'LENDING_FUND');
  const termId = normalizeLendingTerm(data.termId);
  const interestBps = normalizeInterestBps(data.interestBps);
  if (!account.state.deltas.has(data.tokenId)) {
    throw refuse('LENDING_TOKEN_NOT_ENABLED', data.tokenId);
  }
  addMessage(newState, `Lending pool funding requested: ${data.amount} token=${data.tokenId}`);
  return queueAccountTx(newState, hubEntityId, {
    type: 'lending_fund',
    data: {
      positionId: normalizeEntityRef(data.positionId),
      hubEntityId,
      lenderEntityId: normalizeEntityRef(newState.entityId),
      tokenId: data.tokenId,
      amount: data.amount,
      termId,
      interestBps,
    },
  });
};

export const handleLendingBorrowEntityTx: EntityTxHandler<'lendingBorrow'> = (newState, { data }) => {
  const { hubEntityId } = requireHubAccount(newState, data.hubEntityId);
  requireIntentId(data.requestId, 'borrow');
  requirePositiveAmount(data.amount, 'LENDING_BORROW');
  const termId = normalizeLendingTerm(data.termId);
  const maxInterestBps = normalizeInterestBps(data.maxInterestBps);
  addMessage(newState, `Loan requested: ${data.amount} token=${data.tokenId}`);
  return queueAccountTx(newState, hubEntityId, {
    type: 'lending_borrow_request',
    data: {
      requestId: normalizeEntityRef(data.requestId),
      hubEntityId,
      borrowerEntityId: normalizeEntityRef(newState.entityId),
      tokenId: data.tokenId,
      amount: data.amount,
      termId,
      maxInterestBps,
      maxLateMs: data.maxLateMs,
      expiresAt: data.expiresAt,
    },
  });
};

export const handleLendingRepayEntityTx: EntityTxHandler<'lendingRepay'> = (newState, { data }) => {
  const { hubEntityId, account } = requireHubAccount(newState, data.hubEntityId);
  requireIntentId(data.loanId, 'loan');
  requirePositiveAmount(data.amount, 'LENDING_REPAY');
  const loanId = normalizeEntityRef(data.loanId);
  // Full repayment removes the claim. A later signed request is stale user
  // input, while a malformed claim that still exists remains an invariant error.
  const claim = account.state.subcontracts?.get(loanId);
  if (!claim) throw refuse('LENDING_LOAN_NOT_FOUND', loanId);
  assertLendingCovenant(claim);
  addMessage(newState, `Loan repayment requested: ${data.loanId}`);
  return queueAccountTx(newState, hubEntityId, {
    type: 'lending_repay',
    data: {
      loanId,
      hubEntityId,
      borrowerEntityId: normalizeEntityRef(newState.entityId),
      tokenId: data.tokenId,
      amount: data.amount,
      claimHash: lendingCovenantHash(claim),
    },
  });
};

export const handleLendingClosePositionEntityTx: EntityTxHandler<'lendingClosePosition'> = (newState, { data }) => {
  const { hubEntityId } = requireHubAccount(newState, data.hubEntityId);
  requireIntentId(data.positionId, 'lend');
  addMessage(newState, `Lending position close requested: ${data.positionId}`);
  return queueAccountTx(newState, hubEntityId, {
    type: 'lending_close_request',
    data: {
      positionId: normalizeEntityRef(data.positionId),
      hubEntityId,
      lenderEntityId: normalizeEntityRef(newState.entityId),
    },
  });
};
