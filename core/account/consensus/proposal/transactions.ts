import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { AccountOutput, AccountReplica, AccountTx } from '../../../types/account';
import type { AccountDraftReplica } from '../../state/account-state-draft';
import type { AccountConsensusContext } from '../context';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardAccountTransition,
} from '../../state/candidate-overlay';
import { isLeftEntity } from '../../utils';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { applyAccountTx } from '../../tx/apply';
import { createStructuredLogger, shortHash } from '../../../support/logger';
import { getNextSettlementNonce } from '../../../protocol/settlement/operations';
import type {
  AccountEndedOpening,
  AccountFailedDirectPayment,
  AccountFailedHtlcLock,
  AccountFailedLendingDisbursement,
  AccountRefusedTransaction,
  ProposalDroppedTransaction,
} from '../types';
import {
  ACCOUNT_TX_FAILURE_DISPOSITIONS,
  type AccountTxFailureDisposition,
  type AccountTxRejection,
} from '../../tx/apply-types';
import { accountTxRejectionMessage, assertNever, isLocallySentHtlcFailure } from '../../tx/apply-result';
import { accountTxFrameDigest } from '../frame/hash';
import {
  isClockRefusableAccountTx,
  isCrossJOpeningAccountTx,
} from '../dispute/deadline-policy';
import { endedOpenings, openingWithoutRoom } from '../opening-refusal';
import { isHeldTrustedForward, isTrustedPayerLeg, payeeRefusedLast } from '../held-forward';

const accountLog = createStructuredLogger('account');

export type ProposalTransactionEffects = {
  events: string[];
  failedHtlcLocks: AccountFailedHtlcLock[];
  failedDirectPayments: AccountFailedDirectPayment[];
  failedLendingDisbursements: AccountFailedLendingDisbursement[];
  /** Every other transaction removed for good. */
  refusedTransactions: AccountRefusedTransaction[];
  endedOpenings: AccountEndedOpening[];
  /** Commit-time effects of the validated txs, kept for the prepared ACK commit. */
  candidateEffects: AccountOutput[];
  timedOutHashlocks: AccountFailedHtlcLock[];
};

export type ValidatedProposalTransactions = ProposalTransactionEffects & {
  clonedMachine: AccountReplica;
  validTxs: AccountTx[];
  txsToRemove: AccountTx[];
  deferredTxCount: number;
  droppedTransactions: ProposalDroppedTransaction[];
  optimisticBatch: boolean;
};

type ProposalTransactionContext = {
  consensusContext: AccountConsensusContext;
  account: AccountReplica;
  proposalWindow: readonly AccountTx[];
  frameTimestamp: number;
  frameJHeight: number;
};

type AppliedProposalTx = {
  tx: AccountTx;
  result: Awaited<ReturnType<typeof applyAccountTx>>;
};

const createTransactionEffects = (): ProposalTransactionEffects => ({
  events: [],
  failedHtlcLocks: [],
  failedDirectPayments: [],
  failedLendingDisbursements: [],
  refusedTransactions: [],
  endedOpenings: [],
  candidateEffects: [],
  timedOutHashlocks: [],
});

/**
 * One overlay for a multi-tx Account proposal. Mixed HLT sequences swap then
 * payment per user adapter; Hub may still see both in one Entity proposal.
 * If both txs share a proposal window, keep one overlay; the old swap-only
 * predicate fell back to begin/commit per tx.
 * A failed tx still discards the whole overlay and retries per-tx.
 */
const OPTIMISTIC_ACCOUNT_TX_TYPES = new Set<AccountTx['type']>([
  // Delta insertion has only draft-local effects. Replaying the same row is
  // idempotent; a rejected row still discards this draft and uses per-tx rejects.
  // A full valid window must not clone its entire mempool once per insertion.
  'add_delta',
  'swap_resolve',
  'cross_pull_lock',
  'swap_offer',
  'htlc_lock',
  'htlc_resolve',
  'direct_payment',
]);

export const proposalWindowCanUseOptimisticBatch = (txs: readonly AccountTx[]): boolean =>
  txs.length > 1 && txs.every(tx => OPTIMISTIC_ACCOUNT_TX_TYPES.has(tx.type));

/**
 * A lock shares its frame with locks only, because the other half must carry the same orders. A lock without room comes as
 * ordinary work, to be dropped. Counterexample: in [close of A, lock of B] the close gives B its room back, and both
 * Accounts then wait for a half that the sibling never sent. Behind the close, B opens like any other order.
 */
const mixesLockWithOtherWork = (txs: readonly AccountTx[]): boolean =>
  txs.some(isCrossJOpeningAccountTx) && !txs.every(isCrossJOpeningAccountTx);

const shouldUseOptimisticProposalBatch = (
  txs: readonly AccountTx[],
  hasLocalCreditorPolicy: boolean,
): boolean =>
  !hasLocalCreditorPolicy
  && proposalWindowCanUseOptimisticBatch(txs)
  && !mixesLockWithOtherWork(txs)
  && !txs.some(isTrustedPayerLeg);

const isRefreshableStaleSettlementHanko = (
  account: AccountReplica,
  tx: AccountTx,
  rejection: AccountTxRejection,
): boolean => {
  if (tx.type !== 'settle_transition' || tx.data.kind !== 'hanko') return false;
  if (
    rejection.kind !== 'settlement_hanko_nonce_mismatch' ||
    rejection.basis !== 'account'
  ) {
    return false;
  }
  const workspace = account.state.settlementWorkspace;
  const requiredNonce = getNextSettlementNonce(account);
  return Boolean(
    workspace &&
    workspace.nonceAtSign === undefined &&
    tx.data.revision === workspace.revision &&
    tx.data.workspaceHash.toLowerCase() === workspace.workspaceHash.toLowerCase() &&
    rejection.suppliedNonce === tx.data.settlementNonce &&
    rejection.requiredNonce === requiredNonce &&
    rejection.suppliedNonce !== requiredNonce,
  );
};

const applyProposalTransaction = async (
  context: ProposalTransactionContext,
  machine: AccountDraftReplica,
  tx: AccountTx,
): Promise<AppliedProposalTx> => {
  const result = await applyAccountTx(
    machine,
    tx,
    isLeftEntity(context.account.proofHeader.fromEntity, context.account.proofHeader.toEntity),
    context.frameTimestamp,
    context.frameJHeight,
    true,
    context.consensusContext,
  );
  return { tx, result };
};

const collectSuccessfulTransaction = (
  account: ProposalTransactionContext['account'],
  effects: ProposalTransactionEffects,
  validTxs: AccountTx[],
  applied: AppliedProposalTx,
): void => {
  const { tx, result } = applied;
  if (!result.ok) throw new Error('ACCOUNT_TX_COLLECT_REJECTED');
  validTxs.push(tx);
  effects.events.push(...result.events);
  effects.candidateEffects.push(...(result.candidateEffects ?? []));
  if (HEAVY_LOGS) {
    accountLog.debug('tx.result', {
      type: tx.type,
      outcome: result.outcome,
    });
  }
  switch (result.outcome) {
    case 'htlc_error':
      if (isLocallySentHtlcFailure(account, result)) {
        effects.timedOutHashlocks.push({ hashlock: result.hashlock, reason: result.reason ?? 'unknown' });
      }
      return;
    case 'applied':
    case 'htlc_secret':
    case 'swap_offer_created':
    case 'swap_cancel_requested':
    case 'swap_cancelled':
      return;
    default:
      assertNever(result);
  }
};

const throwCriticalProposalFailure = (
  tx: AccountTx,
  rejection: AccountTxRejection,
): void => {
  const reason = accountTxRejectionMessage(rejection);
  // Upserts and user-initiated clears are user-authored proposals. Invalid amounts
  // or clears racing a peer hanko must be evicted with a typed rejection, not poison
  // the Runtime before an honest tx can run.
  if (
    tx.type === 'settle_transition' &&
    tx.data.kind !== 'upsert' &&
    tx.data.kind !== 'clear'
  ) {
    throw new Error(`SETTLEMENT_TRANSITION_PROPOSAL_FAILED:${tx.data.kind}:${reason}`);
  }
  // swap_resolve is emitted only by the deterministic matcher. Rejecting it
  // as ordinary user input would commit the already-matched book while
  // silently discarding its bilateral settlement, permanently diverging the
  // cache from Account authority. Fail the isolated Entity candidate instead.
  if (tx.type === 'swap_resolve') {
    throw haltRuntimeFailure(
      'SWAP_RESOLVE_PROPOSAL_FAILED',
      `SWAP_RESOLVE_PROPOSAL_FAILED: offer=${tx.data.offerId} error=${reason}`,
    );
  }
  // A lock that comes up late or without room ends its order. Any other fault cannot come from the peer: our own
  // admission checked the route and that the order has no second lock.
  if (tx.type === 'cross_pull_lock' && rejection.kind === 'validation') {
    throw haltRuntimeFailure("CROSS_J_PULL_LOCK_PROPOSAL_FAILED", `CROSS_J_PULL_LOCK_PROPOSAL_FAILED: ` +
      `order=${tx.data.route.orderId} leg=${tx.data.leg} error=${reason}`);
  }
  if (tx.type === 'cross_pull_close') {
    throw haltRuntimeFailure("CROSS_J_PULL_CLOSE_PROPOSAL_FAILED", `CROSS_J_PULL_CLOSE_PROPOSAL_FAILED: pull=${tx.data.pullId} error=${reason}`);
  }
};

const proposalFailureDisposition = (
  account: AccountReplica,
  tx: AccountTx,
  rejection: AccountTxRejection,
): Extract<AccountTxFailureDisposition, 'retry' | 'reject'> => {
  if (
    (rejection.kind === 'settlement_signed_account_frozen' && tx.type !== 'settle_transition') ||
    rejection.kind === 'htlc_lock_capacity' ||
    // The hub owes this money already, whatever keeps the payment back now.
    isHeldTrustedForward(tx) ||
    // The peer can spend or revoke the capacity a queued fill was admitted on. The fill waits for it to return.
    (rejection.kind === 'exposure_capacity' && tx.type === 'swap_resolve') ||
    isRefreshableStaleSettlementHanko(account, tx, rejection)
  ) {
    return ACCOUNT_TX_FAILURE_DISPOSITIONS.retry;
  }
  return ACCOUNT_TX_FAILURE_DISPOSITIONS.reject;
};

const classifyFailedTransaction = (
  machine: AccountReplica,
  applied: AppliedProposalTx,
  effects: ProposalTransactionEffects,
): 'deferred' | 'remove' => {
  const { tx, result } = applied;
  if (result.ok) throw new Error('ACCOUNT_TX_PROPOSAL_CLASSIFY_OK');
  const disposition = proposalFailureDisposition(machine, tx, result.rejection);
  if (disposition === ACCOUNT_TX_FAILURE_DISPOSITIONS.retry) {
    effects.events.push(...result.events);
    accountLog.info('tx.deferred', { type: tx.type, reason: result.rejection.message });
    return 'deferred';
  }
  throwCriticalProposalFailure(tx, result.rejection);
  accountLog.warn('frame.validation_failed', {
    txType: tx.type,
    rejection: result.rejection,
  });
  if (tx.type === 'direct_payment') effects.failedDirectPayments.push({ data: tx.data, reason: result.rejection.message });
  else if (tx.type === 'lending_disburse') effects.failedLendingDisbursements.push(tx.data);
  else if (tx.type === 'cross_pull_lock') {
    // Nothing waits for room: the other half would stay signed at the Hub without an end.
    const reason = result.rejection.kind === 'cross_j_opening_late' ? 'too-late' : openingWithoutRoom(tx.data.leg);
    effects.endedOpenings.push(...endedOpenings([tx], reason));
  } else if (tx.type !== 'htlc_lock') effects.refusedTransactions.push({ tx, reason: result.rejection.message });
  else {
    effects.failedHtlcLocks.push({
      hashlock: tx.data.hashlock,
      reason: result.rejection.message,
    });
    accountLog.debug('htlc_lock.cancel_queued', { hashlock: shortHash(tx.data.hashlock) });
  }
  return 'remove';
};

/** Our own credit policy holds this tx back. An opening ends its order instead: its other half must not wait. */
const deferCreditorPolicyTx = (
  index: number,
  tx: AccountTx,
  reason: string,
  effects: ProposalTransactionEffects,
  droppedTransactions: ProposalDroppedTransaction[],
): 'deferred' | 'removed' => {
  const disposition = isCrossJOpeningAccountTx(tx) ? 'removed' : 'deferred';
  if (isCrossJOpeningAccountTx(tx)) effects.endedOpenings.push(...endedOpenings([tx], openingWithoutRoom(tx.data.leg)));
  effects.events.push(reason);
  accountLog.info('tx.deferred', { type: tx.type, reason, disposition });
  droppedTransactions.push({
    index,
    txDigest: accountTxFrameDigest(tx),
    code: 'ACCOUNT_CREDIT_POLICY_DEFERRED',
    message: reason,
    disposition,
  });
  return disposition;
};

const validateOptimisticBatch = async (
  context: ProposalTransactionContext,
): Promise<{ machine: AccountReplica; applied: AppliedProposalTx[] } | null> => {
  if (!shouldUseOptimisticProposalBatch(context.proposalWindow, Boolean(context.consensusContext.validateLocalCreditorRisk))) return null;
  const transition = beginAccountTransition(context.account);
  const machine = accountTransitionView(transition);
  const applied: AppliedProposalTx[] = [];
  try {
    for (const tx of context.proposalWindow) {
      if (HEAVY_LOGS) accountLog.debug('batch.optimistic_tx', { type: tx.type });
      const result = await applyProposalTransaction(context, machine, tx);
      if (!result.result.ok) {
        discardAccountTransition(transition);
        return null;
      }
      applied.push(result);
    }
    const committed = commitAccountTransition(transition, 'proposalBatch').account;
    if (context.consensusContext.validateLocalCreditorRisk?.(context.account, committed)) return null;
    return { machine: committed, applied };
  } catch (error) {
    discardAccountTransition(transition);
    throw error;
  }
};

const isSettlementHankoTx = (candidateTx: AccountTx): boolean =>
  candidateTx.type === 'settle_transition' && candidateTx.data.kind === 'hanko';

const canGrowProposerDebtRisk = (candidateTx: AccountTx): boolean =>
  candidateTx.type === 'direct_payment'
  || candidateTx.type === 'htlc_lock'
  || candidateTx.type === 'swap_offer'
  || (candidateTx.type === 'settle_transition' && candidateTx.data.kind === 'upsert')
  || candidateTx.type === 'cross_pull_lock'
  || candidateTx.type === 'lending_fund'
  || candidateTx.type === 'lending_disburse'
  || candidateTx.type === 'lending_close_payout';

const breaksPairIsolation = (accepted: AccountTx, candidate: AccountTx): boolean =>
  isClockRefusableAccountTx(accepted) !== isClockRefusableAccountTx(candidate)
  || (isSettlementHankoTx(accepted) && canGrowProposerDebtRisk(candidate))
  || (canGrowProposerDebtRisk(accepted) && isSettlementHankoTx(candidate))
  || mixesLockWithOtherWork([accepted, candidate])
  || isTrustedPayerLeg(accepted) || isTrustedPayerLeg(candidate);

const breaksProposalFrameIsolation = (acceptedTxs: readonly AccountTx[], tx: AccountTx): boolean =>
  acceptedTxs.some(accepted => breaksPairIsolation(accepted, tx));

export const validateProposalTransactions = async (
  context: ProposalTransactionContext,
): Promise<ValidatedProposalTransactions> => {
  const effects = createTransactionEffects();
  const validTxs: AccountTx[] = [];
  const txsToRemove: AccountTx[] = [];
  const droppedTransactions: ProposalDroppedTransaction[] = [];
  let deferredTxCount = 0;
  const holdForwards = payeeRefusedLast(context.account) && context.proposalWindow.some(isHeldTrustedForward);
  const optimistic = holdForwards ? null : await validateOptimisticBatch(context);
  if (optimistic) {
    for (const applied of optimistic.applied) {
      collectSuccessfulTransaction(
        context.account,
        effects,
        validTxs,
        applied,
      );
    }
    return {
      ...effects,
      clonedMachine: optimistic.machine,
      validTxs,
      txsToRemove,
      deferredTxCount,
      droppedTransactions,
      optimisticBatch: true,
    };
  }

  let clonedMachine = context.account;
  for (const [index, tx] of context.proposalWindow.entries()) {
    // Enforce pairwise frame isolation across every already-accepted tx so a
    // neutral prefix never lets settlement Hanko mix with debt growth.
    if (breaksProposalFrameIsolation(validTxs, tx)) break;
    if (holdForwards && isHeldTrustedForward(tx)) {
      deferCreditorPolicyTx(index, tx, 'TRUSTED_FORWARD_WAITS_FOR_PAYEE', effects, droppedTransactions);
      deferredTxCount += 1;
      continue;
    }
    if (HEAVY_LOGS) accountLog.debug('tx.process', { type: tx.type });
    const transition = beginAccountTransition(clonedMachine);
    const txMachine = accountTransitionView(transition);
    let applied: AppliedProposalTx;
    try {
      applied = await applyProposalTransaction(context, txMachine, tx);
    } catch (error) {
      discardAccountTransition(transition);
      throw error;
    }
    if (!applied.result.ok) {
      discardAccountTransition(transition);
      const disposition = classifyFailedTransaction(clonedMachine, applied, effects);
      if (disposition === 'deferred') deferredTxCount += 1;
      else txsToRemove.push(tx);
      droppedTransactions.push({
        index,
        txDigest: accountTxFrameDigest(tx),
        code: applied.result.rejection.code,
        message: applied.result.rejection.message,
        disposition: disposition === 'deferred' ? 'deferred' : 'removed',
      });
      continue;
    }
    const creditorError =
      context.consensusContext.validateLocalCreditorRisk?.(clonedMachine, txMachine)
      ?? context.consensusContext.validateLocalCreditorRisk?.(context.account, txMachine);
    if (creditorError) {
      discardAccountTransition(transition);
      const disposition = deferCreditorPolicyTx(index, tx, creditorError, effects, droppedTransactions);
      if (disposition === 'deferred') deferredTxCount += 1;
      else txsToRemove.push(tx);
      continue;
    }
    clonedMachine = commitAccountTransition(transition, 'proposalTx').account;
    collectSuccessfulTransaction(
      context.account,
      effects,
      validTxs,
      applied,
    );
  }
  return {
    ...effects,
    clonedMachine,
    validTxs,
    txsToRemove,
    deferredTxCount,
    droppedTransactions,
    optimisticBatch: false,
  };
};
