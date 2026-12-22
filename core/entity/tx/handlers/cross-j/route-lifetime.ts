import { haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import { isCrossJurisdictionTerminalStatus, cloneCrossJurisdictionRoute } from '../../../../extensions/cross-j/index';
import { CROSS_J_ROUTE_RECHECK_MS, crossJRouteEnd } from '../../../../extensions/cross-j/deadlines';
import {
  crossJurisdictionBookAdmissionKey,
  deleteCrossJurisdictionBookAdmission,
} from '../../../../extensions/cross-j/orderbook';
import { hasCrossJurisdictionBookOrder } from '../../../../books/swap/cross-j';
import type { AccountReplica, AccountTx } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { scheduleHook } from '../../../scheduler';
import { ensureEntityCollectionCandidate } from '../../../state/persistent-collection-map';
import { findAccountKey, normalizeEntityRef } from '../../account-key';

const isSourceHub = (state: EntityState, route: CrossJurisdictionSwapRoute): boolean =>
  normalizeEntityRef(route.source.counterpartyEntityId) === normalizeEntityRef(state.entityId);

const wakeRouteAt = (state: EntityState, route: CrossJurisdictionSwapRoute, triggerAt: number): void => {
  if (!state.crontabState) {
    throw haltRuntimeFailure('CROSS_J_EXPIRY_CRONTAB_MISSING', `CROSS_J_EXPIRY_CRONTAB_MISSING:${route.orderId}`);
  }
  scheduleHook(state.crontabState, {
    id: `cross-j-expiry:${route.orderId}`,
    type: 'cross_j_orderbook_sweep',
    triggerAt,
    data: { orderId: route.orderId },
  });
};

/**
 * One wake per stored route owns the rest of its life: the source Hub closes an open order at its expiry,
 * and everyone forgets the order once neither chain can pay it any more.
 */
export const armCrossJurisdictionRoute = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  const now = state.timestamp;
  const expiresAt = Number(route.expiresAt);
  if (now < expiresAt && isSourceHub(state, route) && !isCrossJurisdictionTerminalStatus(route.status)) {
    return wakeRouteAt(state, route, expiresAt);
  }
  const end = crossJRouteEnd(route);
  wakeRouteAt(state, route, now < end ? end : now + CROSS_J_ROUTE_RECHECK_MS);
};

/** An opening that commits after the expiry never trades: the source Hub closes it in the next wake. */
export const armLateCrossJurisdictionOpening = (state: EntityState, route: CrossJurisdictionSwapRoute): void =>
  wakeRouteAt(state, route, state.timestamp + 1);

export const storeCrossJurisdictionRoute = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  const routes = ensureEntityCollectionCandidate(state.crossJurisdictionSwaps, cloneCrossJurisdictionRoute);
  state.crossJurisdictionSwaps = routes;
  const isNew = !routes.has(route.orderId);
  routes.set(route.orderId, route);
  if (isNew) armCrossJurisdictionRoute(state, route);
};

const accountTxNamesOrder = (tx: AccountTx, orderId: string): boolean => {
  switch (tx.type) {
    case 'cross_pull_lock': return tx.data.crossJurisdiction.orderId === orderId;
    case 'cross_pull_close': return tx.data.proof.orderId === orderId;
    case 'swap_offer':
    case 'swap_cancel_request': return tx.data.offerId === orderId;
    default: return false;
  }
};

const accountNeedsRoute = (
  account: AccountReplica,
  staged: readonly AccountTx[],
  route: CrossJurisdictionSwapRoute,
): boolean =>
  // A dispute still reads the route, and only a reopened Account is done with it.
  account.status !== 'active'
  || [route.sourcePull, route.targetPull].some(pull => pull !== undefined && account.state.pulls?.has(pull.pullId))
  || account.state.swapOffers.has(route.orderId)
  || [...(account.pendingFrame?.accountTxs ?? []), ...account.mempool, ...staged]
    .some(tx => accountTxNamesOrder(tx, route.orderId));

/** While this is true the route must stay: something in this Entity's own state still names the order. */
export const isCrossJurisdictionRouteNeeded = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): boolean => {
  const admission = state.crossJurisdictionBookAdmissions?.get(crossJurisdictionBookAdmissionKey(route));
  if (admission && admission.status !== 'closed') return true;
  if (hasCrossJurisdictionBookOrder(state, route)) return true;
  const local = normalizeEntityRef(state.entityId);
  return [route.source, route.target].some(leg => {
    const [first, second] = [normalizeEntityRef(leg.entityId), normalizeEntityRef(leg.counterpartyEntityId)];
    if (first !== local && second !== local) return false;
    const accountId = findAccountKey(state, first === local ? second : first);
    const account = accountId ? state.accounts.get(accountId) : undefined;
    if (!accountId || !account) return false;
    return accountNeedsRoute(account, env.accountAuthorityEntityStage?.stagedAccountTxs(accountId) ?? [], route);
  });
};

export const deleteCrossJurisdictionRoute = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  const routes = ensureEntityCollectionCandidate(state.crossJurisdictionSwaps, cloneCrossJurisdictionRoute);
  state.crossJurisdictionSwaps = routes;
  routes.delete(route.orderId);
  deleteCrossJurisdictionBookAdmission(state, route);
};
