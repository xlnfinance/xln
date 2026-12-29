import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { AccountOutput, AccountReplica, AccountTx } from '../../../types/account';
import type { AccountDraftReplica } from '../../state/account-state-draft';
import type { AccountConsensusContext } from '../context';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardUncommittedTransition,
} from '../../state/candidate-overlay';
import { isLeftEntity } from '../../utils';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { applyAccountTx } from '../../tx/apply';
import { createStructuredLogger } from '../../../support/logger';
import { getNextSettlementNonce } from '../../../protocol/settlement/operations';
import type {
  AccountFailedIntents,
  ProposalDroppedTransaction,
} from '../types';
import { noFailedIntents } from '../result';
import type {
  AccountTxRejection,
  ApplyAccountTxOk,
  ApplyAccountTxRejected,
  ApplyAccountTxResult,
} from '../../tx/apply-types';
import { recordOwnLockEnd } from '../../tx/apply-result';
import { accountTxFrameDigest } from '../frame/hash';
import {
  isClockRefusableAccountTx,
  isCrossJOpeningAccountTx,
  reopensEndedHtlc,
} from '../dispute/deadline-policy';
import { endedOpenings, openingWithoutRoom } from '../opening-refusal';
import { isHeldTrustedForward, isTrustedPayerLeg, payeeRefusedLast } from '../held-forward';

const accountLog = createStructuredLogger('account');

export type ValidatedProposalTransactions = {
  clonedMachine: AccountReplica;
  validTxs: AccountTx[];
  txsToRemove: AccountTx[];
  deferredTxCount: number;
  droppedTransactions: ProposalDroppedTransaction[];
  optimisticBatch: boolean;
  events: string[];
  /** Transactions removed for good, by the event that tells about them. */
  failed: AccountFailedIntents;
  /** Effects of the validated txs, kept for the prepared ACK commit. */
  candidateEffects: AccountOutput[];
  ownLocksEnded: string[];
};

type ProposalTransactionContext = {
  consensusContext: AccountConsensusContext;
  account: AccountReplica;
  proposalWindow: readonly AccountTx[];
  frameTimestamp: number;
  frameJHeight: number;
};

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

const reopensHtlcInWindow = (txs: readonly AccountTx[]): boolean => {
  const ended = new Set<string>();
  for (const tx of txs) {
    if (tx.type === 'htlc_resolve') ended.add(tx.data.lockId.toLowerCase());
    else if (tx.type === 'htlc_lock' && ended.has(tx.data.lockId.toLowerCase())) return true;
  }
  return false;
};

const shouldUseOptimisticProposalBatch = (
  txs: readonly AccountTx[],
  hasLocalCreditorPolicy: boolean,
): boolean =>
  !hasLocalCreditorPolicy
  && proposalWindowCanUseOptimisticBatch(txs)
  && !mixesLockWithOtherWork(txs)
  && !reopensHtlcInWindow(txs)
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

const applyProposalTransaction = (
  { account, frameTimestamp, frameJHeight, consensusContext }: ProposalTransactionContext,
  machine: AccountDraftReplica,
  tx: AccountTx,
): Promise<ApplyAccountTxResult> => applyAccountTx(
  machine,
  tx,
  isLeftEntity(account.proofHeader.fromEntity, account.proofHeader.toEntity),
  frameTimestamp,
  frameJHeight,
  { consensusContext },
);

const collectSuccessfulTransaction = (
  account: AccountReplica,
  validated: ValidatedProposalTransactions,
  tx: AccountTx,
  result: ApplyAccountTxOk,
): void => {
  validated.validTxs.push(tx);
  validated.events.push(...result.events);
  validated.candidateEffects.push(...(result.candidateEffects ?? []));
  if (HEAVY_LOGS) accountLog.debug('tx.result', { type: tx.type, outcome: result.outcome });
  recordOwnLockEnd(account, result, validated);
};

/** This tx is not in the frame: it waits in the queue, or leaves it for good. */
const dropTransaction = (
  validated: ValidatedProposalTransactions,
  dropped: Omit<ProposalDroppedTransaction, 'txDigest'>,
  tx: AccountTx,
): void => {
  if (dropped.disposition === 'deferred') validated.deferredTxCount += 1;
  else validated.txsToRemove.push(tx);
  validated.droppedTransactions.push({ ...dropped, txDigest: accountTxFrameDigest(tx) });
};

const throwCriticalProposalFailure = (
  tx: AccountTx,
  rejection: AccountTxRejection,
): void => {
  const reason = rejection.message;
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

/** What stopped this tx can pass, so it waits in the queue. */
const waitsForRetry = (account: AccountReplica, tx: AccountTx, rejection: AccountTxRejection): boolean =>
  (rejection.kind === 'settlement_signed_account_frozen' && tx.type !== 'settle_transition') ||
  rejection.kind === 'htlc_lock_capacity' ||
  // The hub owes this money already, whatever keeps the payment back now.
  isHeldTrustedForward(tx) ||
  // The peer can spend or revoke the capacity a queued fill was admitted on. The fill waits for it to return.
  (rejection.kind === 'exposure_capacity' && tx.type === 'swap_resolve') ||
  isRefreshableStaleSettlementHanko(account, tx, rejection);

const settleFailedTransaction = (
  validated: ValidatedProposalTransactions,
  tx: AccountTx,
  { events, rejection }: ApplyAccountTxRejected,
): ProposalDroppedTransaction['disposition'] => {
  if (waitsForRetry(validated.clonedMachine, tx, rejection)) {
    validated.events.push(...events);
    accountLog.info('tx.deferred', { type: tx.type, reason: rejection.message });
    return 'deferred';
  }
  throwCriticalProposalFailure(tx, rejection);
  accountLog.warn('frame.validation_failed', { txType: tx.type, rejection });
  const { failed } = validated;
  const reason = rejection.message;
  switch (tx.type) {
    case 'direct_payment': failed.failedDirectPayments.push({ data: tx.data, reason }); break;
    case 'lending_disburse': failed.failedLendingDisbursements.push(tx.data); break;
    case 'htlc_lock': failed.failedHtlcLocks.push({ hashlock: tx.data.hashlock, reason }); break;
    case 'cross_pull_lock':
      // Nothing waits for room: the other half would stay signed at the Hub without an end.
      failed.endedOpenings.push(...endedOpenings(
        [tx], rejection.kind === 'cross_j_opening_late' ? 'too-late' : openingWithoutRoom(tx.data.leg),
      ));
      break;
    default: failed.refusedTransactions.push({ tx, reason });
  }
  return 'removed';
};

/** Our own credit policy holds this tx back. An opening ends its order instead: its other half must not wait. */
const deferCreditorPolicyTx = (
  validated: ValidatedProposalTransactions,
  index: number,
  tx: AccountTx,
  reason: string,
): void => {
  const opensOrder = isCrossJOpeningAccountTx(tx);
  const disposition = opensOrder ? 'removed' : 'deferred';
  if (opensOrder) validated.failed.endedOpenings.push(...endedOpenings([tx], openingWithoutRoom(tx.data.leg)));
  validated.events.push(reason);
  accountLog.info('tx.deferred', { type: tx.type, reason, disposition });
  dropTransaction(validated, { index, code: 'ACCOUNT_CREDIT_POLICY_DEFERRED', message: reason, disposition }, tx);
};

/** The whole window on one draft, or false when it has to go one by one. */
const validateOptimisticBatch = async (
  context: ProposalTransactionContext,
  validated: ValidatedProposalTransactions,
): Promise<boolean> => {
  const validateCreditor = context.consensusContext.validateLocalCreditorRisk;
  if (!shouldUseOptimisticProposalBatch(context.proposalWindow, Boolean(validateCreditor))) return false;
  const transition = beginAccountTransition(context.account);
  try {
    const machine = accountTransitionView(transition);
    const results: Array<[AccountTx, ApplyAccountTxOk]> = [];
    for (const tx of context.proposalWindow) {
      if (HEAVY_LOGS) accountLog.debug('batch.optimistic_tx', { type: tx.type });
      const result = await applyProposalTransaction(context, machine, tx);
      if (!result.ok) return false;
      results.push([tx, result]);
    }
    validated.clonedMachine = commitAccountTransition(transition, 'proposalBatch').account;
    validated.optimisticBatch = true;
    for (const [tx, result] of results) collectSuccessfulTransaction(context.account, validated, tx, result);
    return true;
  } finally {
    discardUncommittedTransition(transition);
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
  || reopensEndedHtlc(accepted, candidate)
  || isTrustedPayerLeg(accepted) || isTrustedPayerLeg(candidate);

const breaksProposalFrameIsolation = (acceptedTxs: readonly AccountTx[], tx: AccountTx): boolean =>
  acceptedTxs.some(accepted => breaksPairIsolation(accepted, tx));

export const validateProposalTransactions = async (
  context: ProposalTransactionContext,
): Promise<ValidatedProposalTransactions> => {
  const { account } = context;
  const validateCreditor = context.consensusContext.validateLocalCreditorRisk;
  const validated: ValidatedProposalTransactions = {
    clonedMachine: account,
    validTxs: [],
    txsToRemove: [],
    deferredTxCount: 0,
    droppedTransactions: [],
    optimisticBatch: false,
    events: [],
    failed: noFailedIntents(),
    candidateEffects: [],
    ownLocksEnded: [],
  };
  const holdForwards = payeeRefusedLast(account) && context.proposalWindow.some(isHeldTrustedForward);
  if (!holdForwards && await validateOptimisticBatch(context, validated)) return validated;

  for (const [index, tx] of context.proposalWindow.entries()) {
    // Enforce pairwise frame isolation across every already-accepted tx so a
    // neutral prefix never lets settlement Hanko mix with debt growth.
    if (breaksProposalFrameIsolation(validated.validTxs, tx)) break;
    if (holdForwards && isHeldTrustedForward(tx)) {
      deferCreditorPolicyTx(validated, index, tx, 'TRUSTED_FORWARD_WAITS_FOR_PAYEE');
      continue;
    }
    if (HEAVY_LOGS) accountLog.debug('tx.process', { type: tx.type });
    const transition = beginAccountTransition(validated.clonedMachine);
    try {
      const machine = accountTransitionView(transition);
      const result = await applyProposalTransaction(context, machine, tx);
      if (!result.ok) {
        const disposition = settleFailedTransaction(validated, tx, result);
        const { code, message } = result.rejection;
        dropTransaction(validated, { index, code, message, disposition }, tx);
        continue;
      }
      const creditorError = validateCreditor?.(validated.clonedMachine, machine) ?? validateCreditor?.(account, machine);
      if (creditorError) {
        deferCreditorPolicyTx(validated, index, tx, creditorError);
        continue;
      }
      validated.clonedMachine = commitAccountTransition(transition, 'proposalTx').account;
      collectSuccessfulTransaction(account, validated, tx, result);
    } finally {
      discardUncommittedTransition(transition);
    }
  }
  return validated;
};
