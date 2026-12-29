import { cloneIsolatedAccountFrame } from '../../../protocol/state/account-input-clone';
import type { AccountFrame, AccountReplica } from '../../../types/account';

/**
 * Install one already-verified Account frame as the committed head.
 *
 * A committed resolve makes every queued retry of the corresponding lock
 * permanently stale, and a committed `lending_close_request` supersedes any
 * queued auto-derived `lending_rate` so the withdrawal wins priority without
 * waiting behind a stale rate update. Pruning belongs to this Account commit
 * boundary: doing it later from Entity consensus bypasses resident Account
 * workers and forks their envelope from the inline transition.
 */
export const installCommittedAccountFrameHead = (
  account: AccountReplica,
  frame: AccountFrame,
): void => {
  account.currentFrame = cloneIsolatedAccountFrame(frame);
  account.currentHeight = frame.height;

  const resolvedLockIds = new Set(frame.accountTxs.flatMap((tx) =>
    tx.type === 'htlc_resolve' ? [tx.data.lockId] : []));
  const hasLendingCloseRequest = frame.accountTxs.some((tx) => tx.type === 'lending_close_request');
  if (resolvedLockIds.size === 0 && !hasLendingCloseRequest) return;
  account.mempool = account.mempool.filter((tx) =>
    (tx.type !== 'htlc_lock' || !resolvedLockIds.has(tx.data.lockId))
    && (!hasLendingCloseRequest || tx.type !== 'lending_rate'));
};
