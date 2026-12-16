import type { AccountReadView } from '#lib/components/Entity/core/entity-panel-types.ts';

import { compareEntityAssetText } from './../assets/entity-asset-catalog';
import { isMapLike } from '#lib/utils/runtime/liveRuntimeEnv.ts';

export type DisputedAccountView = {
  counterpartyId: string;
  status: 'active' | 'finalized';
};

/** Preparation freezes payments before an on-chain dispute has been observed. */
export function accountPaymentsFrozen(account: Pick<AccountReadView, 'status' | 'activeDispute' | 'disputePrepare'>): boolean {
  return Boolean(account.activeDispute || account.disputePrepare) || (account.status ?? 'active') !== 'active';
}

export function buildDisputedAccountViews(accounts: ReadonlyMap<string, AccountReadView> | undefined): DisputedAccountView[] {
  if (!isMapLike(accounts)) return [];
  const out: DisputedAccountView[] = [];
  for (const [counterpartyId, account] of accounts.entries()) {
    const activeDispute = account.activeDispute;
    const status = String(account.status || '');
    if (status !== 'disputed') continue;
    out.push({
      counterpartyId: String(counterpartyId),
      status: activeDispute ? 'active' : 'finalized',
    });
  }
  return out.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return compareEntityAssetText(a.counterpartyId, b.counterpartyId);
  });
}
