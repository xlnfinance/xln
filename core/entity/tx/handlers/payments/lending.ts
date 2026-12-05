import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import type { AccountTx } from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { normalizeInterestBps, normalizeLendingTerm } from '../../../../books/lend/state';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { AccountTxTarget } from '../account';
import { assertLendingCovenant, lendingCovenantHash } from '../../../../protocol/dispute/lending-covenant';
import { normalizeEntityRef } from '../../../../support/boundary-guards';

type EntityTxOf<T extends EntityTx['type']> = Extract<EntityTx, { type: T }>;

type LendingResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs?: AccountTxTarget[];
};

const INTENT_ID_RE = /^(?:lend|borrow|loan)-[0-9a-f]{16}$/;

const processingTrigger = (state: EntityState): EntityInput[] => {
  const firstValidator = state.config.validators[0];
  return firstValidator ? [{ entityId: state.entityId, signerId: firstValidator, entityTxs: [] }] : [];
};

const requireIntentId = (value: string, prefix: 'lend' | 'borrow' | 'loan'): void => {
  const id = normalizeEntityRef(value);
  if (!INTENT_ID_RE.test(id) || !id.startsWith(`${prefix}-`)) {
    throw rejectFailure('LENDING_INTENT_ID_INVALID', `LENDING_INTENT_ID_INVALID:${value}`);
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
    throw rejectFailure('LENDING_HUB_ACCOUNT_MISSING', `LENDING_HUB_ACCOUNT_MISSING:${hub || 'missing'}`);
  }
  return { hubEntityId: hub, account };
};

const queueAccountTx = (
  state: EntityState,
  hubEntityId: string,
  tx: AccountTx,
  message: string,
  mutableFrameState: boolean,
): LendingResult => {
  const newState = prepareEntityTxState(state, mutableFrameState);
  addMessage(newState, message);
  return {
    newState,
    outputs: processingTrigger(state),
    accountTxs: [{ accountId: hubEntityId, tx }],
  };
};

export const handleLendingOfferEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'lendingOffer'>,
  mutableFrameState = false,
): LendingResult => {
  const { hubEntityId, account } = requireHubAccount(entityState, entityTx.data.hubEntityId);
  requireIntentId(entityTx.data.positionId, 'lend');
  requirePositiveAmount(entityTx.data.amount, 'LENDING_FUND');
  const termId = normalizeLendingTerm(entityTx.data.termId);
  const interestBps = normalizeInterestBps(entityTx.data.interestBps);
  if (!account.state.deltas.has(entityTx.data.tokenId)) {
    throw rejectFailure('LENDING_TOKEN_NOT_ENABLED', `LENDING_TOKEN_NOT_ENABLED:${entityTx.data.tokenId}`);
  }
  return queueAccountTx(entityState, hubEntityId, {
    type: 'lending_fund',
    data: {
      positionId: normalizeEntityRef(entityTx.data.positionId),
      hubEntityId,
      lenderEntityId: normalizeEntityRef(entityState.entityId),
      tokenId: entityTx.data.tokenId,
      amount: entityTx.data.amount,
      termId,
      interestBps,
    },
  }, `Lending pool funding requested: ${entityTx.data.amount} token=${entityTx.data.tokenId}`, mutableFrameState);
};

export const handleLendingBorrowEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'lendingBorrow'>,
  mutableFrameState = false,
): LendingResult => {
  const { hubEntityId } = requireHubAccount(entityState, entityTx.data.hubEntityId);
  requireIntentId(entityTx.data.requestId, 'borrow');
  requirePositiveAmount(entityTx.data.amount, 'LENDING_BORROW');
  const termId = normalizeLendingTerm(entityTx.data.termId);
  const maxInterestBps = normalizeInterestBps(entityTx.data.maxInterestBps);
  return queueAccountTx(entityState, hubEntityId, {
    type: 'lending_borrow_request',
    data: {
      requestId: normalizeEntityRef(entityTx.data.requestId),
      hubEntityId,
      borrowerEntityId: normalizeEntityRef(entityState.entityId),
      tokenId: entityTx.data.tokenId,
      amount: entityTx.data.amount,
      termId,
      maxInterestBps,
      maxLateMs: entityTx.data.maxLateMs,
      expiresAt: entityTx.data.expiresAt,
    },
  }, `Loan requested: ${entityTx.data.amount} token=${entityTx.data.tokenId}`, mutableFrameState);
};

export const handleLendingRepayEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'lendingRepay'>,
  mutableFrameState = false,
): LendingResult => {
  const { hubEntityId, account } = requireHubAccount(entityState, entityTx.data.hubEntityId);
  requireIntentId(entityTx.data.loanId, 'loan');
  requirePositiveAmount(entityTx.data.amount, 'LENDING_REPAY');
  const loanId = normalizeEntityRef(entityTx.data.loanId);
  // Full repayment removes the claim. A later signed request is stale user
  // input, while a malformed claim that still exists remains an invariant error.
  if (!account.state.subcontracts?.has(loanId)) {
    throw rejectFailure('LENDING_LOAN_NOT_FOUND', `LENDING_LOAN_NOT_FOUND:${loanId}`);
  }
  const claim = account.state.subcontracts.get(loanId);
  assertLendingCovenant(claim);
  return queueAccountTx(entityState, hubEntityId, {
    type: 'lending_repay',
    data: {
      loanId: normalizeEntityRef(entityTx.data.loanId),
      hubEntityId,
      borrowerEntityId: normalizeEntityRef(entityState.entityId),
      tokenId: entityTx.data.tokenId,
      amount: entityTx.data.amount,
      claimHash: lendingCovenantHash(claim),
    },
  }, `Loan repayment requested: ${entityTx.data.loanId}`, mutableFrameState);
};

export const handleLendingClosePositionEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'lendingClosePosition'>,
  mutableFrameState = false,
): LendingResult => {
  const { hubEntityId } = requireHubAccount(entityState, entityTx.data.hubEntityId);
  requireIntentId(entityTx.data.positionId, 'lend');
  return queueAccountTx(entityState, hubEntityId, {
    type: 'lending_close_request',
    data: {
      positionId: normalizeEntityRef(entityTx.data.positionId),
      hubEntityId,
      lenderEntityId: normalizeEntityRef(entityState.entityId),
    },
  }, `Lending position close requested: ${entityTx.data.positionId}`, mutableFrameState);
};
