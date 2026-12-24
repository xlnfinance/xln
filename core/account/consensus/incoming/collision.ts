import type { AccountDisputeHanko, AccountFrame, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import {
  isClockCreditRefusableAccountTx, isCreditRefusableAccountTx, isolatedTargetPull, isTargetRepayment,
} from '../dispute/deadline-policy';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { createStructuredLogger, shortHash, shortId } from '../../../support/logger';
import { isLeftEntity } from '../../utils';
import { accountInputAck, accountInputProposal } from '../flush';
import { prependUniqueMempoolTxs } from '../helpers';
import type {
  AccountCommittedFrame,
  AccountFailedDirectPayment,
  AccountFailedHtlcLock,
  AccountRefusedTransaction,
  HandleAccountInputResult,
} from '../types';
import { accountInputApplied, rejectAccountInput } from '../result';
import { countOp } from '../../../support/performance/op-counters';
import { computeFrameHash } from '../frame/hash';

const collisionLog = createStructuredLogger('account.collision');

export type AccountAckTarget = {
  ackHeight: number | undefined;
};

export const resolveAccountAckTarget = (
  account: AccountReplica,
  input: AccountInput,
  normalizedInputHeight: number | undefined,
): AccountAckTarget => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  const pendingHeight = Number(account.pendingFrame?.height ?? 0);
  const bundledNewFrameHeight =
    proposal?.frame === undefined || proposal.frame === null ? undefined : Number(proposal.frame.height);
  const ackTargetsPendingFrame =
    Boolean(ack) &&
    Boolean(account.pendingFrame) &&
    (normalizedInputHeight === pendingHeight ||
      (bundledNewFrameHeight !== undefined && bundledNewFrameHeight === pendingHeight + 1));
  return {
    ackHeight: ackTargetsPendingFrame ? pendingHeight : normalizedInputHeight,
  };
};

const isSameHeightSimultaneousProposalAck = (
  account: AccountReplica,
  input: AccountInput,
  normalizedInputHeight: number | undefined,
): boolean => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  const pendingHeight = Number(account.pendingFrame?.height ?? 0);
  return (
    Boolean(ack) &&
    Boolean(proposal) &&
    pendingHeight > 0 &&
    Number(proposal?.frame.height ?? 0) === pendingHeight &&
    Number(normalizedInputHeight ?? 0) === pendingHeight - 1
  );
};

export const handleUnmatchedAck = (
  account: AccountReplica,
  input: AccountInput,
  normalizedInputHeight: number | undefined,
  ackProcessed: boolean,
  events: string[],
  phase: 'before_frame' | 'after_frame',
): HandleAccountInputResult | undefined => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  if (!ack || ackProcessed) return undefined;

  if (phase === 'before_frame') {
    if (!account.pendingFrame || isSameHeightSimultaneousProposalAck(account, input, normalizedInputHeight)) {
      return undefined;
    }
    const pending = account.pendingFrame.height;
    return rejectAccountInput(
      'ACCOUNT_INPUT_ACK_UNMATCHED',
      `Unmatched ACK with pending frame: ` +
        `inputHeight=${String(normalizedInputHeight ?? 'none')} ` +
        `pending=${pending} ` +
        `newFrame=${String(proposal?.frame.height ?? 'none')}`,
      events,
    );
  }

  if (proposal) return undefined;
  const pending = account.pendingFrame?.height ?? 'none';
  return rejectAccountInput(
    'ACCOUNT_INPUT_ACK_UNMATCHED',
    `Unmatched ACK: height=${String(normalizedInputHeight ?? 'none')} ` + `pending=${String(pending)}`,
    events,
  );
};

// A refusal at n+1 alone cannot end the hub's pending opening at n.
// Let a subsequent RIGHT payment reach full replay only when it returns
// existing credit on this very token. The usual proof and state-root
// checks still run before any rollback or mutation of the pending frame.
const canReplayTargetRepayment = (
  account: AccountReplica,
  pending: AccountFrame,
  received: AccountFrame,
  proof: AccountDisputeHanko | undefined,
): boolean => {
  const pull = isolatedTargetPull(pending);
  const n = account.currentDisputeProofNonce;
  if (!pull || !proof?.hanko || proof.proposerIsLeft || n === undefined
    || account.state.settlementWorkspace?.nonceAtSign !== undefined
    || !account.counterpartyDisputeProofHanko || !account.counterpartyDisputeProofProposerIsLeft
    || account.counterpartyDisputeProofNonce !== n + 1 || proof.proofNonce <= n + 1) return false;
  return isTargetRepayment(account.state, pull.tokenId, received);
};

export const resolveSameHeightIncomingFrame = (
  account: AccountReplica,
  receivedFrame: AccountFrame,
  receivedFrameHash: string,
  events: string[],
  committedFrames: AccountCommittedFrame[],
  proof?: AccountDisputeHanko,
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
  if (localIsLeft && !canReplayTargetRepayment(account, account.pendingFrame, receivedFrame, proof)) {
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

/** Drop peer-refused credit intents while restoring any non-credit txs to the head of mempool. */
export const evictRefusedPendingFrame = (
  account: AccountReplica,
  events: string[],
  reason: string,
): {
  failedDirectPayments: AccountFailedDirectPayment[];
  failedHtlcLocks: AccountFailedHtlcLock[];
  refusedTransactions: AccountRefusedTransaction[];
} => {
  const failedDirectPayments: AccountFailedDirectPayment[] = [];
  const failedHtlcLocks: AccountFailedHtlcLock[] = [];
  const refusedTransactions: AccountRefusedTransaction[] = [];
  if (!account.pendingFrame) return { failedDirectPayments, failedHtlcLocks, refusedTransactions };
  const { height, accountTxs } = account.pendingFrame;
  const restoredTxs: AccountTx[] = [];
  for (const tx of accountTxs) {
    if (tx.type === 'direct_payment') {
      failedDirectPayments.push({ data: tx.data, reason });
    } else if (tx.type === 'htlc_lock') {
      failedHtlcLocks.push({ hashlock: tx.data.hashlock, reason });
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
  return { failedDirectPayments, failedHtlcLocks, refusedTransactions };
};

export const applySameHeightIncomingFrameRollback = (
  account: AccountReplica,
  receivedFrame: AccountFrame,
  receivedFrameHash: string,
  events: string[],
): void => {
  /*
   * RIGHT yields to LEFT. A refused target opening also yields to a
   * newer certified repayment. The original proposal never became bilateral,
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
