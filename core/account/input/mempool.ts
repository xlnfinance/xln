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

/** Free slots for optional local work. It must fit here, never fail the peer's valid frame or ACK that triggered it. */
export const accountMempoolHeadroom = (account: AccountMempoolSubject): number =>
  Math.max(0, LIMITS.ACCOUNT_MEMPOOL_SIZE - account.mempool.length - pendingAccountTxCount(account));

/** Says whether an Account still has a slot, and takes it. */
export type TakeAccountSlot = (accountId: string) => boolean;

/**
 * INVARIANT: a refund that an Entity queues by itself, from a chain event or a due deadline, takes a free slot or waits.
 * One full Account must not refuse the event or the wake, which carry the work of every other Account too. Waiting loses
 * nothing: the lock stays in the Account, and its timelock asks again once a slot is free.
 */
export const createAccountSlots = (
  accounts: { get(accountId: string): AccountMempoolSubject | undefined },
  stage: { stagedAccountTxs(accountId: string): readonly AccountTx[] } | undefined,
  queued: readonly { accountId: string }[],
): TakeAccountSlot => {
  const free = new Map<string, number>();
  return accountId => {
    const account = accounts.get(accountId);
    if (!account) return true;
    const slots = free.get(accountId) ?? accountMempoolHeadroom(account)
      - (stage?.stagedAccountTxs(accountId).length ?? 0)
      - queued.filter(entry => entry.accountId === accountId).length;
    if (slots <= 0) return false;
    free.set(accountId, slots - 1);
    return true;
  };
};

export const assertAccountMempoolWithinLimit = (
  account: AccountMempoolSubject,
  context: string,
): void => {
  if (!Array.isArray(account.mempool)) {
    throw new Error(`ACCOUNT_MEMPOOL_INVALID: context=${context}`);
  }
  const pending = pendingAccountTxCount(account);
  const outstanding = account.mempool.length + pending;
  if (outstanding <= LIMITS.ACCOUNT_MEMPOOL_SIZE) return;
  throw rejectFailure(
    'ACCOUNT_MEMPOOL_LIMIT_EXCEEDED',
    `ACCOUNT_MEMPOOL_LIMIT_EXCEEDED: context=${context} ` +
      `mempool=${account.mempool.length} pending=${pending} ` +
      `outstanding=${outstanding} limit=${LIMITS.ACCOUNT_MEMPOOL_SIZE}`,
  );
};

export const assertAccountMempoolAdmission = (
  account: AccountMempoolSubject,
  incoming: number,
  context: string,
): void => {
  assertAccountMempoolWithinLimit(account, context);
  if (!Number.isSafeInteger(incoming) || incoming < 0) {
    throw new Error(`ACCOUNT_MEMPOOL_INCOMING_INVALID: context=${context} incoming=${incoming}`);
  }
  const pending = pendingAccountTxCount(account);
  const next = account.mempool.length + pending + incoming;
  if (next <= LIMITS.ACCOUNT_MEMPOOL_SIZE) return;
  throw rejectFailure(
    'ACCOUNT_MEMPOOL_LIMIT_EXCEEDED',
    `ACCOUNT_MEMPOOL_LIMIT_EXCEEDED: context=${context} ` +
      `mempool=${account.mempool.length} pending=${pending} incoming=${incoming} ` +
      `limit=${LIMITS.ACCOUNT_MEMPOOL_SIZE}`,
  );
};

export const appendAccountMempoolTxs = (
  account: AccountMempoolSubject,
  txs: readonly AccountTx[],
  context: string,
): void => {
  assertAccountMempoolAdmission(account, txs.length, context);
  if (txs.length > 0) account.mempool.push(...txs);
};
