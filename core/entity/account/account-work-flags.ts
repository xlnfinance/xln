import { asTokenId } from '../../protocol/units';
import { getDefaultRebalancePolicy } from '../../account/config/defaults';
import { hasTokenUsdRate, requireCatalogAnchor } from '../../jurisdiction/machine/config/usd-reference-rate';
import type { EntityTokenUsdAnchors } from '../../jurisdiction/machine/jurisdiction-runtime';
import { openAccountProposal } from '../../account/consensus/dispute/policy';
import { hasQueuedWork } from '../../account/consensus/held-forward';
import { hasPendingSettlementTransition } from '../../account/tx/handlers/settlement/transition';
import { deriveDelta } from '../../account/utils';
import type { AccountReplica } from '../../types/account';
import { isLeftEntity } from '../id';

export const ACCOUNT_WORK_QUEUED = 1 as const;
export const ACCOUNT_WORK_PENDING = 2 as const;
export const ACCOUNT_WORK_REBALANCE = 4 as const;

export type AccountWorkFlag =
  | typeof ACCOUNT_WORK_QUEUED
  | typeof ACCOUNT_WORK_PENDING
  | typeof ACCOUNT_WORK_REBALANCE;

export type AccountWorkMask = number & { readonly __brand: 'AccountWorkMask' };

const hasWithdrawalWork = (
  ownerEntityId: string,
  counterpartyId: string,
  account: AccountReplica,
  anchorOf: EntityTokenUsdAnchors,
): boolean => {
  if (account.pendingFrame || hasPendingSettlementTransition(account)) return false;
  const workspace = account.state.settlementWorkspace;
  const ownerIsLeft = isLeftEntity(ownerEntityId, counterpartyId);
  if (workspace) {
    return workspace.status === 'ready_to_submit' &&
      workspace.lastModifiedByLeft === ownerIsLeft &&
      workspace.executorIsLeft === ownerIsLeft &&
      workspace.ops.length > 0 &&
      workspace.ops.every(op => op.type === 'c2r') &&
      Boolean(ownerIsLeft ? workspace.rightHanko : workspace.leftHanko);
  }
  for (const [rawTokenId, delta] of account.state.deltas) {
    const tokenId = asTokenId(rawTokenId);
    if ((account.state.requestedRebalance.get(tokenId) ?? 0n) > 0n) continue;
    const derived = deriveDelta(delta, ownerIsLeft);
    const availableCollateral = derived.outCollateral - derived.outTotalHold;
    // Most Account rows have no withdrawable collateral. Avoid both registry
    // lookup and policy construction for that overwhelmingly common hot path.
    if (availableCollateral <= 0n) continue;
    // INVARIANT: only an anchored token has a USD soft limit to exceed. The
    // hub never withdraws collateral of an unanchored token on its own.
    const anchor = anchorOf(tokenId);
    if (anchor.kind !== 'anchored') continue;
    if (availableCollateral > getDefaultRebalancePolicy(anchor).r2cRequestSoftLimit) return true;
  }
  return false;
};

/**
 * Work a periodic tick can still move. A submitted request waits for the chain, and a disputed
 * Account keeps its request for ever: polling for either signs one empty Entity frame per second.
 */
export const accountNeedsRebalanceTick = (
  ownerEntityId: string,
  counterpartyId: string,
  account: AccountReplica,
  anchorOf: EntityTokenUsdAnchors,
): boolean => {
  if ((account.status ?? 'active') !== 'active') return false;
  const submitted = account.shadow.rebalance.submittedAtByToken;
  return [...account.state.requestedRebalance]
    .some(([tokenId, amount]) => amount > 0n && (submitted.get(tokenId) ?? 0) === 0)
    || hasWithdrawalWork(ownerEntityId, counterpartyId, account, anchorOf);
};

const catalogSlotAnchor: EntityTokenUsdAnchors = tokenId =>
  hasTokenUsdRate(tokenId) ? requireCatalogAnchor(tokenId) : { kind: 'unanchored', tokenId };

/**
 * Deterministic projection of one committed Account leaf.
 *
 * Scheduler indexes are part of the persistent Account-map value graph, not
 * hidden caches on EntityState. Recovery therefore rebuilds the same
 * runnable set from the same Account leaves, while a path-copy Account update
 * changes the leaf and its work mask atomically.
 */
export const classifyAccountWork = (
  ownerEntityId: string,
  counterpartyId: string,
  account: AccountReplica,
): AccountWorkMask => {
  let mask = 0;
  // Money that waits for a payee may wait for ever. It must neither rotate a leader nor keep a node from stopping.
  if (hasQueuedWork(account)) mask |= ACCOUNT_WORK_QUEUED;
  if (openAccountProposal(account)) mask |= ACCOUNT_WORK_PENDING;
  // The flag also decides certified rebalance kicks, so it stays wider than accountNeedsRebalanceTick.
  // A leaf projection has no Entity config in reach, so it indexes by the catalog row of the
  // token id. This only selects which Accounts the tick looks at; the tick and the handler
  // decide by the committed reference rows. It covers every row today (each sits on a catalog
  // slot with the same decimals and rate); a row outside the catalog would not be indexed.
  if ([...account.state.requestedRebalance.values()].some(amount => amount > 0n)
    || hasWithdrawalWork(ownerEntityId, counterpartyId, account, catalogSlotAnchor)) mask |= ACCOUNT_WORK_REBALANCE;
  return mask as AccountWorkMask;
};

export const accountWorkMaskHas = (
  mask: AccountWorkMask | undefined,
  flag: AccountWorkFlag,
): boolean => ((mask ?? 0) & flag) !== 0;
