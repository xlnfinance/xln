import type { AccountTx } from '../../../../../types/account';
import type { EntityState } from '../../../../types';
import { uncommittedAccountTxs } from '../../../../../account/input/mempool';
import { swapKey } from '../../../../../books/swap/swap-execution';

export interface AccountTxTarget {
  accountId: string;
  tx: AccountTx;
}

export type SwapResolveEnqueueData = Extract<AccountTx, { type: 'swap_resolve' }>['data'];

export function hasQueuedSwapResolveForEntityState(
  hubState: EntityState,
  queuedSwapResolutions: Set<string>,
  accountId: string,
  offerId: string,
): boolean {
  if (queuedSwapResolutions.has(swapKey(accountId, offerId))) return true;
  const account = hubState.accounts.get(accountId);
  return account !== undefined
    && uncommittedAccountTxs(account).some(tx => tx.type === 'swap_resolve' && tx.data.offerId === offerId);
}

export function queueUniqueSwapResolveForEntityState(
  accountTxs: AccountTxTarget[],
  hubState: EntityState,
  queuedSwapResolutions: Set<string>,
  accountId: string,
  data: SwapResolveEnqueueData,
): boolean {
  if (hasQueuedSwapResolveForEntityState(hubState, queuedSwapResolutions, accountId, data.offerId)) {
    return false;
  }
  queuedSwapResolutions.add(swapKey(accountId, data.offerId));
  accountTxs.push({ accountId, tx: { type: 'swap_resolve', data } });
  return true;
}
