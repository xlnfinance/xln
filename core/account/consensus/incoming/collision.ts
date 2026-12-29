import type { AccountFrame, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import {
  isClockCreditRefusableAccountTx, isCreditRefusableAccountTx, isCrossJOpeningAccountTx,
} from '../dispute/deadline-policy';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { createStructuredLogger, shortHash, shortId } from '../../../support/logger';
import { isLeftEntity } from '../../utils';
import { accountInputAck, accountInputProposal } from '../flush';
import { prependUniqueMempoolTxs } from '../helpers';
import { endedOpenings } from '../opening-refusal';
import { isHeldTrustedForward, isTrustedPayerLeg } from '../held-forward';
import type {
  AccountCommittedFrame,
  AccountEndedOpening,
  AccountFailedDirectPayment,
  AccountFailedHtlcLock,
  AccountFailedLendingDisbursement,
  AccountRefusedTransaction,
  HandleAccountInputResult,
} from '../types';
import { accountInputApplied, rejectAccountInput } from '../result';
import { countOp } from '../../../support/performance/op-counters';
import { computeFrameHash } from '../frame/hash';

const collisionLog = createStructuredLogger('account.collision');

/**
 * An ACK names a frame that we hold: the one in flight, the current one or one before it. Any other
 * is refused with the frame beside it, as Rust does, whatever that frame says.
 */
export const refuseUnmatchedAck = (
  account: AccountReplica,
  input: AccountInput,
  events: string[],
): HandleAccountInputResult => rejectAccountInput(
  'ACCOUNT_INPUT_ACK_UNMATCHED',
  `Unmatched ACK: height=${accountInputAck(input)?.height ?? 'none'} pending=${account.pendingFrame?.height ?? 'none'}`,
  events,
);

export const resolveSameHeightIncomingFrame = (
  account: AccountReplica,
  receivedFrame: AccountFrame,
  receivedFrameHash: string,
  events: string[],
  committedFrames: AccountCommittedFrame[],
): HandleAccountInputResult | true | undefined => {
  if (!account.pendingFrame || receivedFrame.height !== account.pendingFrame.height) {
    return undefined;
  }

  /*
   * Each side may propose once at a height. If both race, valid LEFT wins.
   *
   * This is an off-chain Account-frame rule: Depository never compares frame
   * heights. On-chain it binds the same canonical left/right account identity,
   * requires the counterparty Hanko, and accepts only a strictly newer nonce.
   * A unilateral same-height proposal therefore cannot become enforceable;
   * only the collision winner can acquire both parties' authorization.
   *
   * Selected-proposer or alternating designs would add view state without
   * improving this invariant. Wall time, retries, HTLC expiry and settlement
   * evidence never participate in collision resolution.
   */
  const localIsLeft = isLeftEntity(account.proofHeader.fromEntity, account.proofHeader.toEntity);
  if (HEAVY_LOGS) {
    collisionLog.debug('frame.tiebreaker', {
      from: shortId(account.proofHeader.fromEntity),
      to: shortId(account.proofHeader.toEntity),
      isLeft: localIsLeft,
    });
  }
  if (localIsLeft) {
    events.push(`📤 LEFT-WINS: Ignored RIGHT's frame ${receivedFrame.height} ` + `(waiting for their ACK)`);
    countOp('account.collision.leftWins');
    collisionLog.debug('frame.left_wins_ignored', {
      from: shortId(account.proofHeader.fromEntity),
      to: shortId(account.proofHeader.toEntity),
      height: receivedFrame.height,
      pendingHeight: account.pendingFrame.height,
    });
    if (account.mempool.length > 0) {
      events.push(`⚠️ LEFT has ${account.mempool.length} pending txs while waiting for RIGHT's ACK`);
    }
    const pendingProposal = account.pendingAccountInput
      ? accountInputProposal(account.pendingAccountInput)
      : undefined;
    if (!pendingProposal || computeFrameHash(account.pendingFrame) !== pendingProposal.frame.stateHash) {
      throw new Error(`ACCOUNT_COLLISION_PENDING_RESPONSE_MISSING:${receivedFrame.height}`);
    }
    // The original proposal already left in its committed Runtime outbox.
    // A collision must not create a second automatic carry. RIGHT learns the
    // deterministic winner from that original delivery.
    return accountInputApplied({
      events,
      ...(committedFrames.length > 0 && { committedFrames }),
    });
  }
  if (account.lastRollbackFrameHash === receivedFrameHash) {
    collisionLog.debug('rollback.duplicate', {
      frame: shortHash(receivedFrameHash),
    });
    return undefined;
  }
  return true;
};

/** Put the txs of our own unaccepted frame back at the head of the queue, in order. */
export const rollbackPendingFrame = (account: AccountReplica, events: string[]): void => {
  if (!account.pendingFrame) return;
  const { height, accountTxs } = account.pendingFrame;
  const restoredCount = prependUniqueMempoolTxs(account, accountTxs);
  events.push(`🔄 ROLLBACK: Discarded our frame ${height}, restored ${restoredCount}/${accountTxs.length} txs to mempool`);
  delete account.pendingFrame;
  delete account.pendingAccountInput;
  account.rollbackCount += 1;
};

/**
 * Drop peer-refused openings and credit intents while restoring any other txs to the head of mempool. The hub's leg of
 * a Trusted payment is restored too: the payer has paid it already.
 */
export const evictRefusedPendingFrame = (
  account: AccountReplica,
  events: string[],
  reason: string,
): {
  failedDirectPayments: AccountFailedDirectPayment[];
  failedHtlcLocks: AccountFailedHtlcLock[];
  failedLendingDisbursements: AccountFailedLendingDisbursement[];
  refusedTransactions: AccountRefusedTransaction[];
  endedOpenings: AccountEndedOpening[];
} => {
  const failedDirectPayments: AccountFailedDirectPayment[] = [];
  const failedHtlcLocks: AccountFailedHtlcLock[] = [];
  const failedLendingDisbursements: AccountFailedLendingDisbursement[] = [];
  const refusedTransactions: AccountRefusedTransaction[] = [];
  if (!account.pendingFrame) {
    return { failedDirectPayments, failedHtlcLocks, failedLendingDisbursements, refusedTransactions, endedOpenings: [] };
  }
  const { height, accountTxs } = account.pendingFrame;
  const restoredTxs: AccountTx[] = [];
  for (const tx of accountTxs) {
    if (isHeldTrustedForward(tx)) {
      restoredTxs.push(tx);
    } else if (tx.type === 'direct_payment') {
      failedDirectPayments.push({ data: tx.data, reason: isTrustedPayerLeg(tx) ? 'TRUSTED_PAYMENT_HUB_REFUSED' : reason });
    } else if (tx.type === 'htlc_lock') {
      failedHtlcLocks.push({ hashlock: tx.data.hashlock, reason });
    } else if (tx.type === 'lending_disburse') {
      // Peer refused this draw (e.g. expired authorization or clock skew) after retry.
      // Evict it so the bilateral lane never loops, and surface the draw for Entity cleanup.
      failedLendingDisbursements.push(tx.data);
    } else if (tx.type === 'lending_rate') {
      // Re-derived purely from live terms by demandSavingsRenewals after backoff; never pin a refused rate.
      refusedTransactions.push({ tx, reason });
    } else if (isCrossJOpeningAccountTx(tx)) {
      continue;
    } else if (isCreditRefusableAccountTx(tx) || isClockCreditRefusableAccountTx(tx)) {
      refusedTransactions.push({ tx, reason });
    } else {
      restoredTxs.push(tx);
    }
  }
  const restoredCount = restoredTxs.length > 0 ? prependUniqueMempoolTxs(account, restoredTxs) : 0;
  const evictedCount = accountTxs.length - restoredTxs.length;
  events.push(
    restoredCount > 0
      ? `🚫 REFUSED: Discarded our frame ${height}, evicted ${evictedCount} credit tx(s), restored ${restoredCount} tx(s) to mempool`
      : `🚫 REFUSED: Discarded our frame ${height}, evicted ${accountTxs.length} tx(s)`,
  );
  delete account.pendingFrame;
  delete account.pendingAccountInput;
  delete account.lastRollbackFrameHash;
  account.rollbackCount += 1;
  return {
    failedDirectPayments,
    failedHtlcLocks,
    failedLendingDisbursements,
    refusedTransactions,
    endedOpenings: endedOpenings(accountTxs, 'refused'),
  };
};

export const applySameHeightIncomingFrameRollback = (
  account: AccountReplica,
  receivedFrame: AccountFrame,
  receivedFrameHash: string,
  events: string[],
): void => {
  /*
   * RIGHT yields to LEFT. The original proposal never became bilateral,
   * so it lacks the counterparty Hanko required for on-chain enforcement.
   * Restore its intentions once so they can be proposed above the accepted
   * LEFT frame.
   *
   * Never invoke this because time elapsed: a sent Hanko does not expire.
   */
  rollbackPendingFrame(account, events);
  account.lastRollbackFrameHash = receivedFrameHash;
  if (account.rollbackCount > 1) {
    collisionLog.warn('rollback.retry', {
      count: account.rollbackCount,
      frame: shortHash(receivedFrameHash),
    });
  }
  events.push(`📥 Accepted LEFT's frame ${receivedFrame.height} ` + `(we are RIGHT, deterministic tiebreaker)`);
};
