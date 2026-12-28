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
