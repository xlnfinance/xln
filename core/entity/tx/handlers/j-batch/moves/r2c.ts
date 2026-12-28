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

import { QUOTE_EXPIRY_MS } from '../../../../../types/finance/rebalance';
import { addMessage } from '../../../../frame-events';
import type { EntityState } from '../../../../types';
import { getEntityAccountForWrite } from '../../../../state/persistent-account-map';
import { batchAddReserveToCollateral, initJBatch, reserveSpendIssue } from '../../../../../jurisdiction/machine/batch';
import { createStructuredLogger, formatAmount, shortId } from '../../../../../support/logger';
import { depositFitsPair, requireReserveForCandidate } from '../j-batch-reserve-admission';
import type { EntityRuntimeContext } from '../../../../runtime-context';
import { applyEntityAccountEnvelopeUpdate } from '../../../../account-envelope-update';
import { MalformedEntityFrameInputError } from '../../../processing/invariant-errors';
import type { EntityTxHandler, EntityTxOf } from '../../../apply';

const r2cLog = createStructuredLogger('entity.r2c');

/** Spend the accepted quote this deposit answers. A quote that no longer holds stops the deposit with a message. */
const spendRebalanceQuote = (
  env: EntityRuntimeContext,
  state: EntityState,
  { counterpartyId, rebalanceQuoteId, rebalanceFeeAmount, rebalanceFeeTokenId }: EntityTxOf<'r2c'>['data'],
  localReceivingEntity: boolean,
): boolean => {
  if (rebalanceQuoteId === undefined) return true;
  const refuseQuote = (reason: string): false => {
    addMessage(state, `❌ Rebalance fee${reason}`);
    return false;
  };
  const clearQuote = (): void => {
    const account = getEntityAccountForWrite(state.accounts, counterpartyId);
    if (!account) throw new Error(`R2C_QUOTE_WRITE_ACCOUNT_MISSING:${counterpartyId}`);
    applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, { type: 'clearRebalanceActiveQuote' });
  };
  if (!localReceivingEntity) return refuseQuote(' unsupported for remote reserve → account deposits');
  const quote = state.accounts.get(counterpartyId)?.shadow.rebalance.activeQuote;
  if (!quote) return refuseQuote(`: no active quote for ${counterpartyId.slice(-4)}`);
  if (quote.quoteId !== rebalanceQuoteId) {
    return refuseQuote(`: quoteId mismatch (expected ${quote.quoteId}, got ${rebalanceQuoteId})`);
  }
  if (!quote.accepted) return refuseQuote(': quote not accepted');
  if (state.timestamp > quote.quoteId + QUOTE_EXPIRY_MS) {
    clearQuote();
    return refuseQuote(`: quote expired (age: ${state.timestamp - quote.quoteId}ms)`);
  }
  if (rebalanceFeeAmount !== quote.feeAmount) {
    return refuseQuote(`: amount mismatch (expected ${quote.feeAmount}, got ${rebalanceFeeAmount})`);
  }
  if (rebalanceFeeTokenId !== quote.feeTokenId) {
    return refuseQuote(`: tokenId mismatch (expected ${quote.feeTokenId}, got ${rebalanceFeeTokenId})`);
  }
  clearQuote();
  return true;
};

/** A deposit needs an Account that both sides signed, that is open, and that already holds the token. */
const localAccountIssue = (state: EntityState, counterpartyId: string, tokenId: number): string | null => {
  const peer = counterpartyId.slice(-4);
  const account = state.accounts.get(counterpartyId);
  if (!account) return `no account with ${peer}`;
  const status = account.status ?? 'active';
  if (status !== 'active') return `account with ${peer} is ${status}`;
  if (Number(account.currentHeight ?? account.currentFrame?.height ?? 0) < 1) {
    return `wait for counterparty ${peer} to sign account before funding`;
  }
  if (!account.state.deltas.has(tokenId)) return `token ${tokenId} is not in signed account deltas with ${peer}`;
  return null;
};

export const handleR2C: EntityTxHandler<'r2c'> = (newState, { type, data }, env) => {
  const { counterpartyId, receivingEntityId, tokenId, amount } = data;
  const receivingEntity = receivingEntityId ?? newState.entityId;
  const isLocalReceivingEntity = receivingEntity === newState.entityId;

  // A deposit that cannot enter the batch rejects this transaction, as R2R and R2E do.
  const admissionIssue = reserveSpendIssue(receivingEntity, tokenId, amount)
    ?? reserveSpendIssue(counterpartyId, tokenId, amount)
    ?? (receivingEntity === counterpartyId ? 'ACCOUNT_PARTIES_INVALID' : null);
  if (admissionIssue) throw new MalformedEntityFrameInputError(type, admissionIssue);

  const deposit = { receivingEntity, counterparty: counterpartyId, tokenId, amount };
  if (!depositFitsPair(newState.jBatchState?.batch, deposit)) {
    throw new MalformedEntityFrameInputError(type, 'AMOUNT_OVERFLOW');
  }
  requireReserveForCandidate(newState, type, { type: 'reserveToCollateral', ...deposit });

  const accountIssue = isLocalReceivingEntity ? localAccountIssue(newState, counterpartyId, tokenId) : null;
  if (accountIssue) throw new MalformedEntityFrameInputError(type, `❌ Cannot deposit collateral: ${accountIssue}`);

  // A quote that no longer holds is an answer to the hub operator: the transaction applies, nothing is queued.
  if (!spendRebalanceQuote(env, newState, data, isLocalReceivingEntity)) return { newState, outputs: [] };

  // Both entities update balances only from the committed SettlementProcessed event.
  batchAddReserveToCollateral(
    newState.jBatchState ??= initJBatch(), receivingEntity, counterpartyId, tokenId, amount,
  );
  addMessage(newState,
    `📦 Queued R→C: ${amount} token ${tokenId} to ${receivingEntity.slice(-4)}↔${counterpartyId.slice(-4)} (use j_broadcast to commit)`
  );
  r2cLog.debug('jbatch.queued', {
    entity: shortId(newState.entityId),
    receivingEntity: shortId(receivingEntity),
    counterparty: shortId(counterpartyId),
    tokenId,
    amount: formatAmount(amount),
  });
  return { newState, outputs: [], accountTxs: [] };
};
