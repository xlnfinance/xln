import { asTokenId, type TokenId } from '../../protocol/units';
import { getDefaultRebalancePolicy } from '../../account/config/defaults';
import { hasTokenUsdRate, requireCatalogAnchor } from '../../jurisdiction/machine/config/usd-reference-rate';
import type { EntityTokenUsdAnchors } from '../../jurisdiction/machine/jurisdiction-runtime';
import { openAccountProposal } from '../../account/consensus/dispute/policy';
import { hasQueuedWork } from '../../account/consensus/held-forward';
import { hasPendingSettlementTransition } from '../../account/tx/handlers/settlement/transition';
import { deriveDelta } from '../../account/utils';
import type { AccountReplica, DerivedDelta, SettlementWorkspace } from '../../types/account';
import { isLeftEntity } from '../id';

export const ACCOUNT_WORK_QUEUED = 1 as const;
export const ACCOUNT_WORK_PENDING = 2 as const;
export const ACCOUNT_WORK_REBALANCE = 4 as const;

export type AccountWorkFlag =
  | typeof ACCOUNT_WORK_QUEUED
  | typeof ACCOUNT_WORK_PENDING
  | typeof ACCOUNT_WORK_REBALANCE;

export type AccountWorkMask = number & { readonly __brand: 'AccountWorkMask' };

const catalogSlotAnchor: EntityTokenUsdAnchors = tokenId =>
  hasTokenUsdRate(tokenId) ? requireCatalogAnchor(tokenId) : { kind: 'unanchored', tokenId };

/** The settlement that waits only for this side to put it on chain, and that only withdraws collateral. */
export const isExecutableWithdrawal = (workspace: SettlementWorkspace, ownerIsLeft: boolean): boolean =>
  workspace.status === 'ready_to_submit' &&
  workspace.lastModifiedByLeft === ownerIsLeft &&
  workspace.executorIsLeft === ownerIsLeft &&
  workspace.ops.length > 0 &&
  workspace.ops.every(op => op.type === 'c2r') &&
  Boolean(ownerIsLeft ? workspace.rightHanko : workspace.leftHanko);

type ExcessCollateral = Readonly<{ tokenId: TokenId; free: bigint; softLimit: bigint; derived: DerivedDelta }>;

/** Own collateral that no hold needs, per token, where it exceeds the soft limit of that token. */
export const excessCollateral = (
  account: AccountReplica,
  ownerIsLeft: boolean,
  anchorOf: EntityTokenUsdAnchors,
): ExcessCollateral[] => {
  const excess: ExcessCollateral[] = [];
  for (const [rawTokenId, delta] of account.state.deltas) {
    const tokenId = asTokenId(rawTokenId);
    if ((account.state.requestedRebalance.get(tokenId) ?? 0n) > 0n) continue;
    const derived = deriveDelta(delta, ownerIsLeft);
    const free = derived.outCollateral - derived.outTotalHold;
    // Most Account rows have no withdrawable collateral. Avoid both registry
    // lookup and policy construction for that overwhelmingly common hot path.
    if (free <= 0n) continue;
    // INVARIANT: the soft limit is a USD amount, so only an anchored token can
    // exceed it. Collateral of an unanchored token stays where it was put.
    const anchor = anchorOf(tokenId);
    if (anchor.kind !== 'anchored') continue;
    const softLimit = getDefaultRebalancePolicy(anchor).r2cRequestSoftLimit;
    if (free > softLimit) excess.push({ tokenId, free, softLimit, derived });
  }
  return excess;
};

const hasWithdrawalWork = (
  ownerEntityId: string,
  counterpartyId: string,
  account: AccountReplica,
): boolean => {
  if (account.pendingFrame || hasPendingSettlementTransition(account)) return false;
  const workspace = account.state.settlementWorkspace;
  const ownerIsLeft = isLeftEntity(ownerEntityId, counterpartyId);
  return workspace
    ? isExecutableWithdrawal(workspace, ownerIsLeft)
    : excessCollateral(account, ownerIsLeft, catalogSlotAnchor).length > 0;
};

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
  // The flag also decides certified rebalance kicks, so it stays wider than hubRebalanceWorkAt.
  // A leaf projection has no Entity config in reach, so it indexes by the catalog row of the
  // token id. This only selects which Accounts the tick looks at; the tick and the handler
  // decide by the committed reference rows. It covers every row today (each sits on a catalog
  // slot with the same decimals and rate); a row outside the catalog would not be indexed.
  if ([...account.state.requestedRebalance.values()].some(amount => amount > 0n)
    || hasWithdrawalWork(ownerEntityId, counterpartyId, account)) mask |= ACCOUNT_WORK_REBALANCE;
  return mask as AccountWorkMask;
};

export const accountWorkMaskHas = (
  mask: AccountWorkMask | undefined,
  flag: AccountWorkFlag,
): boolean => ((mask ?? 0) & flag) !== 0;
