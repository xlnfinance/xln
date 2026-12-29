import { haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import {
  cloneCrossJurisdictionRoute,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../../extensions/cross-j/index';
import { crossJurisdictionRouteEdge, crossJurisdictionRouteSigner } from '../../../../extensions/cross-j/boundary';
import { crossJurisdictionBookOwnerRef } from '../../../../extensions/cross-j/market';
import { CROSS_J_ROUTE_RECHECK_MS, crossJOpeningEnd } from '../../../../extensions/cross-j/deadlines';
import { hasCrossJurisdictionBookOrder, removeCrossJurisdictionBookOrder } from '../../../../books/swap/cross-j';
import { openAccountProposal } from '../../../../account/consensus/dispute/policy';
import { cloneIsolatedAccountInput } from '../../../../protocol/state/account-input-clone';
import type { AccountInput, AccountReplica, AccountTx, RuntimeOverlayRecord } from '../../../../types/account';
import type {
  CrossJurisdictionOpeningRefusal,
  CrossJurisdictionSwapRoute,
} from '../../../../types/cross-jurisdiction';
import type { EntityAccountInputWork } from '../../../consensus/account/canonical-worklist';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { addMessage } from '../../../frame-events';
import { scheduleHook } from '../../../scheduler';
import { ensureEntityCollectionCandidate } from '../../../state/persistent-collection-map';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import { buildCrossJurisdictionEntityOutput } from '../../j-events-htlc/cross-j-outputs';

/**
 * One wake per stored route: once it can open no more and nothing names it, it is forgotten. The wake never closes an
 * order. Only the user's cancel through the Hub, or a dispute, does that (see core/extensions/cross-j/deadlines.ts).
 */
export const armCrossJurisdictionRoute = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  if (!state.crontabState) {
    throw haltRuntimeFailure('CROSS_J_ROUTE_CRONTAB_MISSING', `CROSS_J_ROUTE_CRONTAB_MISSING:${route.orderId}`);
  }
  const end = crossJOpeningEnd(route);
  scheduleHook(state.crontabState, {
    id: `cross-j-route:${route.orderId}`,
    type: 'cross_j_orderbook_sweep',
    triggerAt: state.timestamp < end ? end : state.timestamp + CROSS_J_ROUTE_RECHECK_MS,
    data: { orderId: route.orderId },
  });
};

export const storeCrossJurisdictionRoute = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  const routes = ensureEntityCollectionCandidate(state.crossJurisdictionSwaps, cloneCrossJurisdictionRoute);
  state.crossJurisdictionSwaps = routes;
  const isNew = !routes.has(route.orderId);
  routes.set(route.orderId, route);
  if (isNew) armCrossJurisdictionRoute(state, route);
};

const accountTxNamesOrder = (tx: AccountTx, orderId: string): boolean => {
  switch (tx.type) {
    case 'cross_pull_lock': return tx.data.route.orderId === orderId;
    case 'cross_pull_close': return tx.data.crossJurisdiction.orderId === orderId;
    case 'swap_cancel_request': return tx.data.offerId === orderId;
    default: return false;
  }
};

const holdsPullOf = (account: AccountReplica, route: CrossJurisdictionSwapRoute): boolean =>
  [route.sourcePull, route.targetPull].some(pull => pull !== undefined && account.state.pulls?.has(pull.pullId));

const accountNeedsRoute = (
  account: AccountReplica,
  staged: readonly AccountTx[],
  route: CrossJurisdictionSwapRoute,
): boolean =>
  // A dispute still reads the route, and only a reopened Account is done with it.
  account.status !== 'active'
  || holdsPullOf(account, route)
  || [...(account.pendingFrame?.accountTxs ?? []), ...account.mempool, ...staged]
    .some(tx => accountTxNamesOrder(tx, route.orderId));

/** While this is true the route must stay: something in this Entity's own state still names the order. */
export const isCrossJurisdictionRouteNeeded = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): boolean => {
  if (hasCrossJurisdictionBookOrder(state, route)) return true;
  const local = normalizeEntityRef(state.entityId);
  // A book-owning Target Hub must retain a partially filled route until the Source Hub confirms removal.
  if (
    route.status === 'partially_filled'
    && local === normalizeEntityRef(route.target.entityId)
    && crossJurisdictionBookOwnerRef(route) === local
  ) {
    return true;
  }
  return [route.source, route.target].some(leg => {
    const [first, second] = [normalizeEntityRef(leg.entityId), normalizeEntityRef(leg.counterpartyEntityId)];
    if (first !== local && second !== local) return false;
    const accountId = findAccountKey(state, first === local ? second : first);
    const account = accountId ? state.accounts.get(accountId) : undefined;
    if (!accountId || !account) return false;
    return accountNeedsRoute(account, env.accountAuthorityEntityStage?.stagedAccountTxs(accountId) ?? [], route);
  });
};

/** The person has one day to read why the order did not open. A Hub tells nobody. */
export const isOpeningRefusalUnread = (state: EntityState, route: CrossJurisdictionSwapRoute): boolean =>
  route.openingRefusal !== undefined
  && state.timestamp < route.updatedAt + CROSS_J_ROUTE_RECHECK_MS
  && crossJurisdictionRouteEdge(route, state.entityId)?.isHub === false;

/** This Hub Entity registered its half of the order, and that half is neither committed here nor over. */
export const isUnansweredHubOpening = (state: EntityState, route: CrossJurisdictionSwapRoute): boolean => {
  const edge = crossJurisdictionRouteEdge(route, state.entityId);
  if (!edge?.isHub || !route.sourcePull || isCrossJurisdictionTerminalStatus(route.status)) return false;
  if (
    (route.status !== 'resting' && route.status !== 'target_prepared')
    || (route.fillSeq ?? 0) > 0
    || (route.cumulativeFillRatio ?? 0) > 0
  ) {
    return false;
  }
  const accountId = findAccountKey(state, edge.partner);
  const account = accountId ? state.accounts.get(accountId) : undefined;
  return !account || !holdsPullOf(account, route);
};

/**
 * The order did not open here. The first reason stays with the route for the person, and the other Entity of this side
 * hears it in the same Runtime frame: a wallet gives up both permissions, a Hub sends its other half alone.
 *
 * Only an order that never opened here ends so. A wallet holds its permission until the pair commits and stores no
 * route before that, so an open order is never shown as refused, whatever a second half of it was answered.
 *
 * `accountId` is the Account whose half ended. Counterexample: another Hub sends a half under the id of this order, and
 * the refusal of that half must not end the order.
 */
export const endCrossJurisdictionOpening = (
  state: EntityState,
  orderId: string,
  reason: CrossJurisdictionOpeningRefusal,
  accountId?: string,
  storageChanges: RuntimeOverlayRecord[] = [],
): EntityInput[] => {
  const permission = state.crossJurisdictionAuthorizations?.get(orderId);
  const known = permission ?? state.crossJurisdictionSwaps?.get(orderId);
  const edge = known && crossJurisdictionRouteEdge(known, state.entityId);
  if (!edge || (!permission && !isUnansweredHubOpening(state, known))) return [];
  if (accountId !== undefined && normalizeEntityRef(accountId) !== edge.partner) return [];
  const route = cloneCrossJurisdictionRoute(known);
  if (edge.isHub) removeCrossJurisdictionBookOrder(state, route, storageChanges);
  transitionCrossJurisdictionRouteStatus(route, 'cancelled', state.timestamp);
  route.openingRefusal = reason;
  storeCrossJurisdictionRoute(state, route);
  if (permission) {
    const permissions = ensureEntityCollectionCandidate(state.crossJurisdictionAuthorizations, cloneCrossJurisdictionRoute);
    state.crossJurisdictionAuthorizations = permissions;
    permissions.delete(orderId);
  }
  addMessage(state, `🌉 Cross-j swap ${orderId} did not open: ${reason}`);
  return [buildCrossJurisdictionEntityOutput(edge.sibling, crossJurisdictionRouteSigner(route, edge.sibling), [
    { type: 'requestCrossJurisdictionClear', data: { orderId, openingRefusal: reason } },
  ])];
};

/** The pending half of this order goes out again. A queued half needs no wake: every frame looks at its queued Accounts. */
export const openingAccountWork = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): EntityAccountInputWork | undefined => {
  const edge = crossJurisdictionRouteEdge(route, state.entityId);
  const accountId = edge && findAccountKey(state, edge.partner);
  const account = accountId ? state.accounts.get(accountId) : undefined;
  if (!accountId || !account?.pendingFrame?.accountTxs.some(tx => accountTxNamesOrder(tx, route.orderId))) return undefined;
  const pending = openAccountProposal(account);
  return pending && { accountId, force: true, response: cloneIsolatedAccountInput(pending) };
};

/** The frame of an order that is over here says so. It travels without its other half, and the wallet refuses its lock. */
export const withOpeningRefusal = (state: EntityState, input: AccountInput): AccountInput => {
  if (input.kind !== 'ack_frame') return input;
  for (const tx of input.proposal.frame.accountTxs) {
    const orderId = tx.type === 'cross_pull_lock' ? tx.data.route.orderId
      : tx.type === 'cross_pull_close' ? tx.data.crossJurisdiction.orderId : undefined;
    const openingRefusal = orderId === undefined ? undefined : state.crossJurisdictionSwaps?.get(orderId)?.openingRefusal;
    if (openingRefusal !== undefined) return { ...input, openingRefusal };
  }
  return input;
};

export const deleteCrossJurisdictionRoute = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  const routes = ensureEntityCollectionCandidate(state.crossJurisdictionSwaps, cloneCrossJurisdictionRoute);
  state.crossJurisdictionSwaps = routes;
  routes.delete(route.orderId);
};
