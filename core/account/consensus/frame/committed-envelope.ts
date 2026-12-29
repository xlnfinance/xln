import { cloneIsolatedAccountFrame } from '../../../protocol/state/account-input-clone';
import type { AccountFrame, AccountReplica } from '../../../types/account';
import { appendAccountMempoolTxs } from '../../input/mempool';
import { advanceCounterpartyBoardHankoRefresh, storeCounterpartyDisputeHanko, type ValidatedCounterpartyDisputeHanko } from '../dispute/hanko';
import { runPostFrameAutoRebalanceCheck } from '../helpers';
import type { AccountInputSession } from '../incoming/session';

/**
 * Install one already-verified Account frame as the committed head.
 *
 * A committed resolve makes every queued retry of the corresponding lock
 * permanently stale. A close request gives withdrawals priority over queued
 * rates on the same Account. Renewals can quote fresh terms after payout.
 * Pruning belongs to this Account commit boundary: doing
 * it later from Entity consensus bypasses resident Account workers and forks
 * their envelope from the inline transition.
 */
export const installCommittedAccountFrameHead = (
  account: AccountReplica,
  frame: AccountFrame,
): void => {
  account.currentFrame = cloneIsolatedAccountFrame(frame);
  account.currentHeight = frame.height;

  const resolvedLockIds = new Set(frame.accountTxs.flatMap((tx) =>
    tx.type === 'htlc_resolve' ? [tx.data.lockId] : []));
  const closingSavings = frame.accountTxs.some(tx => tx.type === 'lending_close_request');
  if (resolvedLockIds.size === 0 && !closingSavings) return;
  account.mempool = account.mempool.filter((tx) =>
    (tx.type !== 'htlc_lock' || !resolvedLockIds.has(tx.data.lockId))
    && (!closingSavings || tx.type !== 'lending_rate'));
};

/** A frame has both Hankos now, whichever side proposed it: it becomes the head, with the evidence that came with it. */
export const installCertifiedAccountFrame = (
  { account, securityContext, committedFrames }: AccountInputSession,
  frame: AccountFrame,
  certificate: Readonly<{
    proposerIsLeft: boolean;
    committedViaNewFrame: boolean;
    /** It must survive, so a later board rotation can prove that both parties committed the frame. */
    counterpartyHanko: string;
    usedPreviousBoard: boolean;
    dispute: ValidatedCounterpartyDisputeHanko | undefined;
  }>,
): void => {
  installCommittedAccountFrameHead(account, frame);
  account.counterpartyFrameHanko = certificate.counterpartyHanko;
  storeCounterpartyDisputeHanko(account, certificate.dispute);
  advanceCounterpartyBoardHankoRefresh(
    account,
    securityContext.counterpartyCertifiedBoard,
    certificate.usedPreviousBoard,
    certificate.dispute,
  );
  // The committed Account graph is frozen at Entity commit, so history may
  // share the live head's frame object; only genesis handlers write
  // accountStateRoot in place, and never on this path.
  committedFrames.push({
    frame: account.currentFrame,
    proposerIsLeft: certificate.proposerIsLeft,
    committedViaNewFrame: certificate.committedViaNewFrame,
  });
};

/** Rebalance sees committed state only: after the head is installed and our own pending frame is gone. */
export const queueAutoRebalance = (
  { context, account, input, securityContext, candidateEffects, events }: AccountInputSession,
  committedBy: 'frame' | 'ACK',
): void => {
  const txs = runPostFrameAutoRebalanceCheck(
    account,
    account.proofHeader.fromEntity,
    input.fromEntityId,
    account.currentFrame.height,
    Math.max(account.currentFrame.timestamp, securityContext.entityTimestamp),
    securityContext.owningEntityIsHub,
    candidateEffects,
    context.resolveMaxRebalanceFeeBps?.(input.fromEntityId),
  );
  if (txs.length === 0) return;
  appendAccountMempoolTxs(account, txs, 'accountConsensus:autoRebalance');
  events.push(`🔄 Auto-rebalance queued ${txs.length} tx(s) after ${committedBy} commit`);
};
