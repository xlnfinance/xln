import { LIMITS } from '../../config/constants';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';
import type { AccountReplica, AccountTx } from '../../types/account';

type AccountMempoolSubject = Pick<AccountReplica, 'mempool'> & {
  pendingFrame?: AccountReplica['pendingFrame'] | undefined;
};

/** What this side has queued and the peer has not signed, in the order in which it would apply. */
export const uncommittedAccountTxs = (
  { mempool, pendingFrame }: Pick<AccountReplica, 'mempool' | 'pendingFrame'>,
  staged: readonly AccountTx[] = [],
): AccountTx[] => [...(pendingFrame?.accountTxs ?? []), ...mempool, ...staged];

const pendingAccountTxCount = (account: AccountMempoolSubject): number =>
  account.pendingFrame?.accountTxs.length ?? 0;

/**
 * INVARIANT: the limit holds ordinary work. The end of an open payment always finds a place.
 * A chain event or a due deadline ends payments of many Accounts at once: one full Account must not refuse it for all, or
 * keep a payer's money because of a full queue. An end is queued only for a lock that a committed frame left open: a peer
 * adds at most as many as an Account holds locks with each frame that it signs, and an exact repeat is not queued twice.
 * Only ordinary work is counted, so a worker that gets a batch and an engine that gets its rows one by one agree.
 */
const mempoolRoom = (...queues: (readonly AccountTx[])[]): number => {
  const room = LIMITS.ACCOUNT_MEMPOOL_SIZE - queues.reduce((sum, queue) => sum + queue.length, 0);
  // The ends are looked for only in a full queue: below that the shorter answer is already right.
  return room > 0 ? room : room + queues.reduce((sum, queue) => sum + queue.filter(tx => tx.type === 'htlc_resolve').length, 0);
};

/** Free slots for optional local work, never more than there are. It must fit here, never fail the peer's valid frame or ACK that triggered it. */
export const accountMempoolHeadroom = (account: AccountMempoolSubject): number =>
  Math.max(0, mempoolRoom(account.mempool, account.pendingFrame?.accountTxs ?? []));

export const assertAccountMempoolWithinLimit = (
  account: AccountMempoolSubject,
  context: string,
): void => {
  if (!Array.isArray(account.mempool)) {
    throw new Error(`ACCOUNT_MEMPOOL_INVALID: context=${context}`);
  }
  const pending = pendingAccountTxCount(account);
  const outstanding = account.mempool.length + pending;
  if (mempoolRoom(account.mempool, account.pendingFrame?.accountTxs ?? []) >= 0) return;
  throw rejectFailure(
    'ACCOUNT_MEMPOOL_LIMIT_EXCEEDED',
    `ACCOUNT_MEMPOOL_LIMIT_EXCEEDED: context=${context} ` +
      `mempool=${account.mempool.length} pending=${pending} ` +
      `outstanding=${outstanding} limit=${LIMITS.ACCOUNT_MEMPOOL_SIZE}`,
  );
};

export const assertAccountMempoolAdmission = (
  account: AccountMempoolSubject,
  incoming: readonly AccountTx[],
  context: string,
): void => {
  assertAccountMempoolWithinLimit(account, context);
  if (mempoolRoom(account.mempool, account.pendingFrame?.accountTxs ?? [], incoming) >= 0) return;
  throw rejectFailure(
    'ACCOUNT_MEMPOOL_LIMIT_EXCEEDED',
    `ACCOUNT_MEMPOOL_LIMIT_EXCEEDED: context=${context} ` +
      `mempool=${account.mempool.length} pending=${pendingAccountTxCount(account)} incoming=${incoming.length} ` +
      `limit=${LIMITS.ACCOUNT_MEMPOOL_SIZE}`,
  );
};

export const appendAccountMempoolTxs = (
  account: AccountMempoolSubject,
  txs: readonly AccountTx[],
  context: string,
): void => {
  assertAccountMempoolAdmission(account, txs, context);
  if (txs.length > 0) account.mempool.push(...txs);
};
