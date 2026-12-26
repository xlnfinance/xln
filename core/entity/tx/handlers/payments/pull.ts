import {
  buildCrossJurisdictionPullBinding,
  getCrossJurisdictionCommittedProofRatio,
  isCrossJurisdictionTerminalStatus,
  transitionCrossJurisdictionRouteStatus,
} from '../../../../extensions/cross-j/index';
import { haltRuntimeFailure, rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import { findAccountKey, normalizeEntityRef } from '../../account-key';
import { accountHasCrossPullCloseQueued } from '../../j-events-htlc/cross-jurisdiction-helpers';
import { getEntityCollectionValueForWrite } from '../../../state/persistent-collection-map';
import type { ApplyEntityTxOptions } from '../../apply';
import type { AccountTxTarget } from '../account';

type CrossPullCloseTx = Extract<EntityTx, { type: 'crossPullClose' }>;
type PullResult = { newState: EntityState; outputs: EntityInput[]; accountTxs: AccountTxTarget[] };

/**
 * The Target half of a paired close. The Source Hub sends it beside its own `cross_pull_close`,
 * so this Hub only repeats the same ladder opening on the Target Account.
 */
export const handleCrossPullCloseEntityTx = (
  _env: EntityRuntimeContext,
  state: EntityState,
  tx: CrossPullCloseTx,
  options?: ApplyEntityTxOptions,
): PullResult => {
  const newState = prepareEntityTxState(state, options?.mutableFrameState);
  const { orderId, binary } = tx.data;
  const routes = newState.crossJurisdictionSwaps;
  const route = routes && getEntityCollectionValueForWrite(routes, orderId);
  // A repeat may come after this Entity has forgotten the order.
  if (!route) throw rejectFailure('CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN', `CROSS_J_PULL_CLOSE_ROUTE_UNKNOWN:${orderId}`);
  const { target, targetPull } = route;
  if (!targetPull || normalizeEntityRef(target.entityId) !== normalizeEntityRef(newState.entityId)) {
    throw haltRuntimeFailure('CROSS_J_PULL_CLOSE_ROUTE_MISSING', `CROSS_J_PULL_CLOSE_ROUTE_MISSING:${orderId}`);
  }
  const { pullId } = targetPull;
  const accountId = findAccountKey(newState, target.counterpartyEntityId);
  if (!accountId) throw haltRuntimeFailure("CROSS_J_PULL_CLOSE_ACCOUNT_MISSING", `CROSS_J_PULL_CLOSE_ACCOUNT_MISSING:${target.counterpartyEntityId}`);
  if (isCrossJurisdictionTerminalStatus(route.status)) {
    addMessage(newState, `❌ Cross-j target pull close ${pullId.slice(0, 8)} blocked: route ${route.status}`);
    return { newState, outputs: [], accountTxs: [] };
  }
  // The sibling Hub wrote this close, so a wrong ladder opening is our own broken invariant and throws.
  // It sees fills first, so the close may run ahead of this copy, never behind it.
  const { fillRatio } = verifyHashLadderBinary(targetPull, binary);
  const known = getCrossJurisdictionCommittedProofRatio(route);
  if (fillRatio < known) {
    throw haltRuntimeFailure('CROSS_J_PULL_CLOSE_ROLLBACK', `CROSS_J_PULL_CLOSE_ROLLBACK:${orderId}:${fillRatio}:${known}`);
  }
  if (route.status === 'clearing' && fillRatio !== known) {
    throw haltRuntimeFailure('CROSS_J_PULL_CLOSE_RATIO_CONFLICT', `CROSS_J_PULL_CLOSE_RATIO_CONFLICT:${orderId}:${fillRatio}:${known}`);
  }
  const existingAccount = newState.accounts.get(accountId);
  if (existingAccount && accountHasCrossPullCloseQueued(existingAccount, pullId) && fillRatio === known) {
    addMessage(newState, `🌉 Cross-j target pull close ${pullId.slice(0, 8)} already queued`);
    return { newState, outputs: [], accountTxs: [] };
  }
  route.cumulativeFillRatio = fillRatio;
  transitionCrossJurisdictionRouteStatus(route, 'clearing', newState.timestamp);
  routes?.set(route.orderId, route);
  const signerId = newState.config.validators[0];
  return {
    newState,
    outputs: signerId ? [{ entityId: newState.entityId, signerId, entityTxs: [] }] : [],
    accountTxs: [{
      accountId,
      tx: {
        type: 'cross_pull_close',
        data: { pullId, crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'), binary },
      },
    }],
  };
};
