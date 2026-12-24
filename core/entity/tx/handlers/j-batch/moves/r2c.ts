/**
 * Deposit Collateral Handler
 *
 * Entity moves own reserve → account collateral (unilateral on-chain action)
 * Reference: 2019src.txt lines 233-239 (reserveToCollateral batchAdd)
 * Reference: Depository.sol reserveToCollateral() (line 1035)
 *
 * A deposit may answer an accepted fee quote. See docs/rebalance.md for the fee flow.
 *
 * Flow:
 * 1. Entity validates sufficient reserve
 * 2. Add R→C operation to jBatch
 * 3. If rebalanceQuoteId present: check the quote and spend it, without moving the fee here
 * 4. Wait for jBatch crontab to broadcast
 * 5. On-chain event triggers bilateral account state update
 */

import type { EntityState, EntityInput } from '../../../../types';
import type { JInput } from '../../../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../../../types/entity-tx';
import { QUOTE_EXPIRY_MS } from '../../../../../types/finance/rebalance';
import { prepareEntityTxState } from '../../../../state-clone';
import { addMessage } from '../../../../frame-events';
import { getEntityAccountForWrite } from '../../../../state/persistent-account-map';
import { batchAddReserveToCollateral, initJBatch, reserveSpendIssue } from '../../../../../jurisdiction/machine/batch';
import { createStructuredLogger, formatAmount, shortId } from '../../../../../support/logger';
import { depositFitsPair, describeReserveIssue, getReserveCandidateIssue } from '../j-batch-reserve-admission';
import type { EntityRuntimeContext } from '../../../../runtime-context';
import { applyEntityAccountEnvelopeUpdate } from '../../../../account-envelope-update';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';

const r2cLog = createStructuredLogger('entity.r2c');

const collectRebalanceFee = (
  env: EntityRuntimeContext,
  originalState: EntityState,
  state: EntityState,
  tx: Extract<EntityTx, { type: 'r2c' }>,
  localReceivingEntity: boolean,
): boolean => {
  const {
    counterpartyId,
    rebalanceQuoteId,
    rebalanceFeeAmount,
    rebalanceFeeTokenId,
  } = tx.data;
  if (rebalanceQuoteId === undefined) return true;
  if (!localReceivingEntity) {
    addMessage(state, '❌ Rebalance fee unsupported for remote reserve → account deposits');
    return false;
  }
  const visible = state.accounts.get(counterpartyId);
  const quote = visible?.shadow.rebalance.activeQuote;
  r2cLog.debug('quote.validate', {
    entity: shortId(originalState.entityId),
    counterparty: shortId(counterpartyId),
    hasAccount: Boolean(visible),
    quote: quote
      ? {
        quoteId: quote.quoteId,
        accepted: quote.accepted,
        feeTokenId: quote.feeTokenId,
        feeAmount: formatAmount(quote.feeAmount),
      }
      : null,
  });
  if (!quote) {
    addMessage(state, `❌ Rebalance fee: no active quote for ${counterpartyId.slice(-4)}`);
    return false;
  }
  if (quote.quoteId !== rebalanceQuoteId) {
    addMessage(state, `❌ Rebalance fee: quoteId mismatch (expected ${quote.quoteId}, got ${rebalanceQuoteId})`);
    return false;
  }
  if (!quote.accepted) {
    addMessage(state, '❌ Rebalance fee: quote not accepted');
    return false;
  }
  if (originalState.timestamp > quote.quoteId + QUOTE_EXPIRY_MS) {
    const account = getEntityAccountForWrite(state.accounts, counterpartyId);
    if (!account) throw new Error(`R2C_QUOTE_WRITE_ACCOUNT_MISSING:${counterpartyId}`);
    applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
      type: 'clearRebalanceActiveQuote',
    });
    addMessage(state, `❌ Rebalance fee: quote expired (age: ${originalState.timestamp - quote.quoteId}ms)`);
    return false;
  }
  if (rebalanceFeeAmount !== quote.feeAmount) {
    addMessage(state, `❌ Rebalance fee: amount mismatch (expected ${quote.feeAmount}, got ${rebalanceFeeAmount})`);
    return false;
  }
  if (rebalanceFeeTokenId !== quote.feeTokenId) {
    addMessage(state, `❌ Rebalance fee: tokenId mismatch (expected ${quote.feeTokenId}, got ${rebalanceFeeTokenId})`);
    return false;
  }
  const account = getEntityAccountForWrite(state.accounts, counterpartyId);
  if (!account) throw new Error(`R2C_QUOTE_WRITE_ACCOUNT_MISSING:${counterpartyId}`);
  applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
    type: 'clearRebalanceActiveQuote',
  });
  r2cLog.debug('fee.collected', {
    entity: shortId(originalState.entityId),
    counterparty: shortId(counterpartyId),
    feeTokenId: rebalanceFeeTokenId,
    feeAmount: formatAmount(rebalanceFeeAmount),
    rebalanceQuoteId,
  });
  return true;
};

const getR2CAdmissionIssue = (
  receivingEntity: string,
  counterpartyId: string,
  tokenId: number,
  amount: bigint,
): string | null => {
  const issue = reserveSpendIssue(receivingEntity, tokenId, amount) ?? reserveSpendIssue(counterpartyId, tokenId, amount);
  return issue ?? (receivingEntity === counterpartyId ? 'ACCOUNT_PARTIES_INVALID' : null);
};

const validateLocalR2CAccount = (
  entityState: EntityState,
  counterpartyId: string,
  tokenId: number,
): string | null => {
  const localAccount = entityState.accounts.get(counterpartyId);
  if (!localAccount) {
    r2cLog.debug('account.missing', {
      entity: shortId(entityState.entityId),
      counterparty: shortId(counterpartyId),
    });
    return `❌ Cannot deposit collateral: no account with ${counterpartyId?.slice(-4)}`;
  }
  if ((localAccount.status ?? 'active') !== 'active') {
    r2cLog.warn('account.closed_or_disputed', {
      entity: shortId(entityState.entityId),
      counterparty: shortId(counterpartyId),
      status: localAccount.status ?? 'closed',
    });
    return `❌ Cannot deposit collateral: account with ${counterpartyId?.slice(-4)} is ${localAccount.status ?? 'closed'}`;
  }
  const signedHeight = Number(localAccount.currentHeight ?? localAccount.currentFrame?.height ?? 0);
  if (signedHeight < 1) {
    r2cLog.warn('account.unsigned', {
      entity: shortId(entityState.entityId),
      counterparty: shortId(counterpartyId),
      signedHeight,
    });
    return `❌ Cannot deposit collateral: wait for counterparty ${counterpartyId?.slice(-4)} to sign account before funding`;
  }
  if (!localAccount.state.deltas.has(tokenId)) {
    r2cLog.warn('account.token_missing', {
      entity: shortId(entityState.entityId),
      counterparty: shortId(counterpartyId),
      tokenId,
    });
    return `❌ Cannot deposit collateral: token ${tokenId} is not in signed account deltas with ${counterpartyId?.slice(-4)}`;
  }
  return null;
};

export async function handleR2C(
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'r2c' }>,
  mutableFrameState = false,
): Promise<{
  newState: EntityState;
  outputs: EntityInput[];
  jOutputs?: JInput[];
  accountTxs?: never[];
}> {
  const { counterpartyId, receivingEntityId, tokenId, amount, rebalanceQuoteId } = entityTx.data;
  const receivingEntity = receivingEntityId ?? entityState.entityId;
  const isLocalReceivingEntity = receivingEntity === entityState.entityId;
  r2cLog.debug('start', {
    entity: shortId(entityState.entityId),
    counterparty: shortId(counterpartyId),
    receivingEntity: shortId(receivingEntity),
    tokenId,
    amount: formatAmount(amount),
    rebalanceQuoteId,
  });
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];

  // A deposit that cannot enter the batch rejects this transaction, as R2R and R2E do.
  const admissionIssue = getR2CAdmissionIssue(receivingEntity, counterpartyId, tokenId, amount);
  if (admissionIssue) throw new MalformedEntityFrameInputError('r2c', admissionIssue);

  const deposit = { receivingEntity, counterparty: counterpartyId, tokenId, amount };
  if (!depositFitsPair(entityState.jBatchState?.batch, deposit)) {
    throw new MalformedEntityFrameInputError('r2c', 'AMOUNT_OVERFLOW');
  }

  // Validate: Do we have enough reserve?
  const reserveIssue = getReserveCandidateIssue(entityState, { type: 'reserveToCollateral', ...deposit });
  if (reserveIssue) {
    r2cLog.debug('reserve.admission_failed', {
      entity: shortId(entityState.entityId),
      tokenId: reserveIssue.tokenId,
      operation: reserveIssue.opType,
      operationIndex: reserveIssue.opIndex,
      unresolvedDebtIndex: reserveIssue.unresolvedDebtIndex,
      currentReserve: formatAmount(reserveIssue.availableAfterDebt),
      amount: formatAmount(reserveIssue.requiredAmount),
    });
    throw new MalformedEntityFrameInputError('r2c', describeReserveIssue(reserveIssue));
  }

  // Validate: Does account exist, stay active, and already commit this tokenId in signed deltas?
  const accountIssue = isLocalReceivingEntity ? validateLocalR2CAccount(entityState, counterpartyId, tokenId) : null;
  if (accountIssue) throw new MalformedEntityFrameInputError('r2c', accountIssue);

  // A quote that no longer holds is an answer to the hub operator: the transaction applies, nothing is queued.
  if (!collectRebalanceFee(
    env,
    entityState,
    newState,
    entityTx,
    isLocalReceivingEntity,
  )) return { newState, outputs };

  // Both entities update balances only from the committed SettlementProcessed event.
  newState.jBatchState ??= initJBatch();
  batchAddReserveToCollateral(newState.jBatchState, receivingEntity, counterpartyId, tokenId, amount);

  addMessage(newState,
    `📦 Queued R→C: ${amount} token ${tokenId} to ${receivingEntity.slice(-4)}↔${counterpartyId.slice(-4)} (use j_broadcast to commit)`
  );

  r2cLog.debug('jbatch.queued', {
    entity: shortId(entityState.entityId),
    receivingEntity: shortId(receivingEntity),
    counterparty: shortId(counterpartyId),
    tokenId,
    amount: formatAmount(amount),
  });

  return { newState, outputs, accountTxs: [] };
}
