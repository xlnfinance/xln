import {
  buildCrossJurisdictionPullBinding,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../../extensions/cross-j/index';
import { halt, refuse } from '../../processing/failures';
import { verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { queueAccountTx } from '../../processing/results';
import { addMessage } from '../../../frame-events';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import { accountHasCrossPullCloseQueued } from '../../j-events-htlc/cross-jurisdiction-helpers';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import type { EntityTxHandler } from '../../apply';

/**
 * The Target half of a paired close. The Source Hub sends it beside its own `cross_pull_close`,
 * so this Hub only repeats the same ladder opening on the Target Account.
 */
export const handleCrossPullCloseEntityTx: EntityTxHandler<'crossPullClose'> = (newState, { data }) => {
  const { orderId, binary } = data;
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  // A repeat may come after this Entity has forgotten the order.
  if (!route) throw refuse('CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN', orderId);
  const { target, targetPull } = route;
  if (!targetPull || normalizeEntityRef(target.entityId) !== normalizeEntityRef(newState.entityId)) {
    throw halt('CROSS_J_PULL_CLOSE_ROUTE_MISSING', orderId);
  }
  const { pullId } = targetPull;
  const accountId = findAccountKey(newState, target.counterpartyEntityId);
  if (!accountId) throw halt('CROSS_J_PULL_CLOSE_ACCOUNT_MISSING', target.counterpartyEntityId);
  if (isCrossJurisdictionTerminalStatus(route.status)) {
    addMessage(newState, `❌ Cross-j target pull close ${pullId.slice(0, 8)} blocked: route ${route.status}`);
    return { newState, outputs: [] };
  }
  // The sibling Hub wrote this close, so a wrong ladder opening is our own broken invariant and throws.
  // It sees fills first, so the close may run ahead of this copy, never behind it.
  const { fillRatio } = verifyHashLadderBinary(targetPull, binary);
  const known = getCrossJurisdictionCommittedProofRatio(route);
  if (fillRatio < known) {
    throw halt('CROSS_J_PULL_CLOSE_ROLLBACK', orderId, fillRatio, known);
  }
  if (route.status === 'clearing' && fillRatio !== known) {
    throw halt('CROSS_J_PULL_CLOSE_RATIO_CONFLICT', orderId, fillRatio, known);
  }
  const existingAccount = newState.accounts.get(accountId);
  if (existingAccount && accountHasCrossPullCloseQueued(existingAccount, pullId) && fillRatio === known) {
    addMessage(newState, `🌉 Cross-j target pull close ${pullId.slice(0, 8)} already queued`);
    return { newState, outputs: [] };
  }
  route.cumulativeFillRatio = fillRatio;
  transitionCrossJurisdictionRouteStatus(route, 'clearing', newState.timestamp);
  routes?.set(route.orderId, route);
  return queueAccountTx(newState, accountId, {
    type: 'cross_pull_close',
    data: { pullId, crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'), binary },
  });
};
