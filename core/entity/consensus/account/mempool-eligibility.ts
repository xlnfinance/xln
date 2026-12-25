import type { AccountReplica, AccountTx } from '../../../types/account';
import { getSignedSettlementWorkspaceTxError } from '../../../account/tx/handlers/settlement/transition';
import { accountTxAwaitsPostCommitHanko } from '../input/hanko-witness';
import { LIMITS } from '../../../config/constants';
import { heldForwardWaits } from '../../../account/consensus/held-forward';

/**
 * A durable Account mempool is not automatically runnable work. A signed
 * settlement intentionally freezes ordinary mutations until its J result is
 * observed, while post-commit Hanko drafts must preserve exact queue order.
 * Keeping those transactions is required for retry safety; repeatedly waking
 * the Entity for them would only manufacture empty Entity heights.
 * `candidates` is the part of the queue that a cross-market opening leaves free to go.
 */
export const accountHasProposableMempool = (
  account: AccountReplica,
  candidates?: readonly AccountTx[],
  stagedTxs: readonly AccountTx[] = [],
): boolean => {
  const allMempool = stagedTxs.length > 0 ? [...account.mempool, ...stagedTxs] : account.mempool;
  if (account.pendingFrame || allMempool.length === 0) return false;
  // During dispute preparation/finalization, unilateral resolve txs are
  // durable transformer evidence, not candidates for another bilateral frame.
  // No Account transaction can wake a non-active Account: preparation and
  // finalized disputes both close the peer ACK lane.
  if ((account.status ?? 'active') !== 'active') return false;
  if (allMempool.some(accountTxAwaitsPostCommitHanko)) return false;
  // Locks past MAX_ACCOUNT_HTLC_LOCKS wait for a resolve to commit; waking the
  // Entity for them only produces idle Account proposals (100 users x every
  // Runtime input hit the cross-J cascade guard).
  const locksFull = (account.state.locks?.size ?? 0) >= LIMITS.MAX_ACCOUNT_HTLC_LOCKS;
  return (candidates ?? allMempool).some((tx) =>
    !(locksFull && tx.type === 'htlc_lock') &&
    !heldForwardWaits(account, tx) &&
    getSignedSettlementWorkspaceTxError(account, tx) === undefined);
};
