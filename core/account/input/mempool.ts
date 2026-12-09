import { LIMITS } from '../../config/constants';
import type { AccountReplica, AccountTx } from '../../types/account';

type AccountMempoolSubject = Pick<AccountReplica, 'mempool'> & {
  pendingFrame?: AccountReplica['pendingFrame'] | undefined;
};

const pendingAccountTxCount = (account: AccountMempoolSubject, context: string): number => {
  const { pendingFrame } = account;
  if (pendingFrame === undefined || pendingFrame === null) return 0;
  if (typeof pendingFrame !== 'object' || !Array.isArray(pendingFrame.accountTxs)) {
    throw new Error(`ACCOUNT_MEMPOOL_PENDING_INVALID: context=${context}`);
  }
  return pendingFrame.accountTxs.length;
};

export const assertAccountMempoolWithinLimit = (
  account: AccountMempoolSubject,
  context: string,
): void => {
  if (!account || typeof account !== 'object' || !Array.isArray(account.mempool)) {
    throw new Error(`ACCOUNT_MEMPOOL_INVALID: context=${context}`);
  }
  const pending = pendingAccountTxCount(account, context);
  const outstanding = account.mempool.length + pending;
  if (outstanding <= LIMITS.ACCOUNT_MEMPOOL_SIZE) return;
  throw new Error(
    `ACCOUNT_MEMPOOL_LIMIT_EXCEEDED: context=${context} ` +
      `mempool=${account.mempool.length} pending=${pending} ` +
      `outstanding=${outstanding} limit=${LIMITS.ACCOUNT_MEMPOOL_SIZE}`,
  );
};

const assertAccountMempoolAdmission = (
  account: AccountMempoolSubject,
  incoming: number,
  context: string,
): void => {
  assertAccountMempoolWithinLimit(account, context);
  if (!Number.isSafeInteger(incoming) || incoming < 0) {
    throw new Error(`ACCOUNT_MEMPOOL_INCOMING_INVALID: context=${context} incoming=${incoming}`);
  }
  const pending = pendingAccountTxCount(account, context);
  const next = account.mempool.length + pending + incoming;
  if (next <= LIMITS.ACCOUNT_MEMPOOL_SIZE) return;
  throw new Error(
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
  if (!Array.isArray(txs)) {
    throw new Error(`ACCOUNT_MEMPOOL_TXS_INVALID: context=${context}`);
  }
  const validated: AccountTx[] = [];
  for (let i = 0; i < txs.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(txs, i)) {
      throw new Error(`ACCOUNT_MEMPOOL_TXS_INVALID: context=${context} sparseIndex=${i}`);
    }
    const tx = txs[i];
    if (!tx || typeof tx !== 'object') {
      throw new Error(`ACCOUNT_MEMPOOL_TXS_INVALID: context=${context} index=${i}`);
    }
    validated.push(tx);
  }
  assertAccountMempoolAdmission(account, validated.length, context);
  for (let i = 0; i < validated.length; i++) {
    account.mempool.push(validated[i]!);
  }
};
