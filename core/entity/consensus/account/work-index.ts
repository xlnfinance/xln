import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityState } from '../../types';
import { accountRoomReader, type AccountRoomReader } from '../../../account/input/mempool';
import type { AccountReplica } from '../../../types/account';
import {
  ACCOUNT_WORK_PENDING,
  ACCOUNT_WORK_QUEUED,
  ACCOUNT_WORK_REBALANCE,
  accountWorkMaskHas,
  type AccountWorkFlag,
} from '../../account/account-work-flags';
import type { EntityAccountMap } from '../../state/persistent-account-map';
import { selectAccountProposalMempoolTxs } from './failed-proposal-followups';
import { isLateOpeningAccountTx } from '../../../account/consensus/dispute/deadline-policy';
import { accountHasProposableMempool } from './mempool-eligibility';

/**
 * Allocation-free Set view over the Account Patricia map's derived work index.
 *
 * The old implementation attached mutable Symbol caches to EntityState. Those
 * caches were absent after recovery, so live and replay could schedule
 * different Account proposals from identical committed bytes. Work membership
 * now changes atomically with the Account leaf and recovery rebuilds it from
 * the same leaves; this view is never an independent authority.
 */
type AccountWorkIdSet = Readonly<{
  size: number;
  has(accountId: string): boolean;
  [Symbol.iterator](): IterableIterator<string>;
}>;

class AccountWorkSetView implements AccountWorkIdSet {
  constructor(
    private readonly accounts: EntityAccountMap,
    private readonly flag: AccountWorkFlag,
  ) {}

  get size(): number {
    return this.accounts.workCount(this.flag);
  }

  has(accountId: string): boolean {
    return accountWorkMaskHas(this.accounts.workMask(accountId), this.flag);
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.accounts.workKeys(this.flag);
  }
}

const workSet = (state: EntityState, flag: AccountWorkFlag): AccountWorkIdSet =>
  new AccountWorkSetView(state.accounts, flag);

export const getQueuedAccountIds = (state: EntityState): AccountWorkIdSet =>
  workSet(state, ACCOUNT_WORK_QUEUED);

export const getRebalanceAccountIds = (state: EntityState): AccountWorkIdSet =>
  workSet(state, ACCOUNT_WORK_REBALANCE);

export const hasQueuedOrPendingAccountWork = (state: EntityState): boolean =>
  state.accounts.workCount(ACCOUNT_WORK_QUEUED) > 0 ||
  state.accounts.workCount(ACCOUNT_WORK_PENDING) > 0;

export const getProposableAccountIds = (state: EntityState): string[] => {
  const accountIds: string[] = [];
  for (const accountId of state.accounts.workKeys(ACCOUNT_WORK_QUEUED)) {
    const account = state.accounts.get(accountId);
    if (account && accountHasProposableMempool(account)) accountIds.push(accountId);
  }
  return accountIds;
};

/**
 * An opening that waits for its sibling leg or for capacity is not work yet: waking for it would write empty Entity
 * frames. A late opening is no work either: it only drops out of the next frame that something else causes.
 */
export const hasAccountWorkNow = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  now: number,
  stagedTxs: readonly import('../../../types/account').AccountTx[] = [],
  roomOf?: AccountRoomReader,
): boolean => {
  const selected = selectAccountProposalMempoolTxs(env, state, account, now, stagedTxs, roomOf);
  const candidates = selected ?? (stagedTxs.length > 0 ? [...account.mempool, ...stagedTxs] : account.mempool);
  return selected !== null
    && accountHasProposableMempool(account, candidates.filter(tx => !isLateOpeningAccountTx(tx, now)), stagedTxs);
};

export const hasProposableAccount = (env: EntityRuntimeContext, state: EntityState): boolean => {
  const roomOf = accountRoomReader();
  for (const accountId of state.accounts.workKeys(ACCOUNT_WORK_QUEUED)) {
    const account = state.accounts.get(accountId);
    if (!account || !accountHasProposableMempool(account)) continue;
    if (hasAccountWorkNow(env, state, account, env.state.timestamp, [], roomOf)) return true;
  }
  return false;
};
