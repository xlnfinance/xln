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

/**
 * Those of these hashlocks whose end by us still waits for the peer. It names only the hashlock, so it would close a newer
 * payment as well. The answer covers all locks of one signed frame in one walk.
 */
export const readUncommittedHtlcEnds = (
  { mempool, pendingFrame }: Pick<AccountReplica, 'mempool' | 'pendingFrame'>,
  hashlocks: ReadonlySet<string>,
  staged: readonly AccountTx[] = [],
): ReadonlySet<string> => {
  const waiting = new Set<string>();
  for (const queue of [pendingFrame?.accountTxs ?? [], mempool, staged]) for (const tx of queue) {
    if (tx.type !== 'htlc_resolve') continue;
    const hashlock = tx.data.lockId.toLowerCase();
    if (hashlocks.has(hashlock)) waiting.add(hashlock);
  }
  return waiting;
};

const pendingAccountTxCount = (account: AccountMempoolSubject): number =>
  account.pendingFrame?.accountTxs.length ?? 0;

/**
 * INVARIANT: the limit holds ordinary work. The end of an open payment always finds a place.
 * A chain event or a due deadline ends payments of many Accounts at once: one full Account must not refuse it for all, or
 * keep a payer's money because of a full queue. An end is queued only for a lock that a committed frame left open: a peer
 * adds at most as many as an Account holds locks with each frame that it signs, and an exact repeat is not queued twice.
 * The inline engine holds new work in the mempool, the worker engine holds the same work staged. Room is one count over
 * all of it, so both decide alike: never subtract a number of staged rows from it.
 */
const mempoolRoom = (...queues: (readonly AccountTx[])[]): number => {
  let room: number = LIMITS.ACCOUNT_MEMPOOL_SIZE;
  for (const queue of queues) for (const tx of queue) if (tx.type !== 'htlc_resolve') room -= 1;
  return room;
};

/** Ends only add room, so they are looked for only when the rows alone do not fit. */
const isWithinMempoolLimit = (...queues: (readonly AccountTx[])[]): boolean =>
  queues.reduce((sum, queue) => sum + queue.length, 0) <= LIMITS.ACCOUNT_MEMPOOL_SIZE || mempoolRoom(...queues) >= 0;

/** Exact free slots for optional local work: an end that comes or goes never changes them. It must fit here, never fail the peer's valid frame or ACK that triggered it. */
export const accountMempoolHeadroom = (account: AccountMempoolSubject, staged: readonly AccountTx[] = []): number =>
  Math.max(0, mempoolRoom(account.mempool, account.pendingFrame?.accountTxs ?? [], staged));

/**
 * Keeps one number per Account while no queue changes. A queue holds up to 10,000 rows, and thousands of locks, payments
 * or cancels may ask for the room of one Account: a count for each of them stopped a hub for half a minute.
 * Use a reader inside one pass, and take a new one after anything that may change a queue.
 */
export const countOncePerAccount = <Account>(count: (account: Account, accountId: string) => number) => {
  const counted = new Map<string, number>();
  return (accountId: string, account: Account): number => {
    const known = counted.get(accountId);
    if (known !== undefined) return known;
    const fresh = count(account, accountId);
    counted.set(accountId, fresh);
    return fresh;
  };
};

/** The free slots of many Accounts, with the work that this frame has staged for them. */
export const accountRoomReader = (stagedAccountTxs?: (accountId: string) => readonly AccountTx[]) =>
  countOncePerAccount<AccountMempoolSubject>((account, accountId) =>
    accountMempoolHeadroom(account, stagedAccountTxs?.(accountId)));

export type AccountRoomReader = ReturnType<typeof accountRoomReader>;

export const assertAccountMempoolWithinLimit = (
  account: AccountMempoolSubject,
  context: string,
): void => {
  if (!Array.isArray(account.mempool)) {
    throw new Error(`ACCOUNT_MEMPOOL_INVALID: context=${context}`);
  }
  const pending = pendingAccountTxCount(account);
  const outstanding = account.mempool.length + pending;
  if (isWithinMempoolLimit(account.mempool, account.pendingFrame?.accountTxs ?? [])) return;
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
  if (isWithinMempoolLimit(account.mempool, account.pendingFrame?.accountTxs ?? [], incoming)) return;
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
