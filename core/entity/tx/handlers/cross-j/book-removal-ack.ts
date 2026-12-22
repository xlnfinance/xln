import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { canonicalPeerCrossJurisdictionRoute } from './peer-route';
import {
  getCrossJurisdictionExecutedAmounts,
  isCrossJurisdictionTerminalStatus,
} from '../../../../extensions/cross-j';
import { markCrossJurisdictionBookAdmissionClosed } from '../../../../extensions/cross-j/orderbook';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { ApplyEntityTxOptions } from '../../apply';
import { normalizeEntityRef } from '../../account-key';
import { liveSourceOrderRoute } from '../../j-events-htlc/cross-jurisdiction-helpers';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { addMessage } from '../../../frame-events';
import { draftPreparedDisputeStartIfReady } from '../dispute';
import { applySourceHubCrossJurisdictionFillProgress } from '../account-cross-j-followups';

export const handleCrossJurisdictionBookOrderRemovedEntityTx = async (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'crossJurisdictionBookOrderRemoved' }>,
  options?: ApplyEntityTxOptions,
) => {
  const newState = prepareEntityTxState(entityState, options?.mutableFrameState);
  // The book owner sends this ACK with a route it supplies: an orderId this
  // source hub never stored, or a mismatched route, is that sender's input.
  const route = canonicalPeerCrossJurisdictionRoute(entityTx.data.route, 'CROSS_J_BOOK_REMOVAL_ACK_ROUTE_INVALID');
  if (normalizeEntityRef(newState.entityId) !== normalizeEntityRef(route.source.counterpartyEntityId)) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ACK_SOURCE_HUB_REQUIRED', `CROSS_J_BOOK_REMOVAL_ACK_SOURCE_HUB_REQUIRED:order=${route.orderId}:entity=${newState.entityId}`);
  }
  if (entityTx.data.orderId !== route.orderId ||
      normalizeEntityRef(entityTx.data.sourceEntityId) !== normalizeEntityRef(route.source.entityId)) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ACK_ROUTE_MISMATCH');
  }
  const visible = newState.accounts.get(entityTx.data.sourceAccountId);
  const currentRoute = newState.crossJurisdictionSwaps?.get(route.orderId);
  if (!currentRoute) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING', `CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING:order=${route.orderId}:account=${entityTx.data.sourceAccountId}`);
  }
  if (normalizeEntityRef(currentRoute.routeHash || '') !== normalizeEntityRef(route.routeHash || '')) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ACK_ROUTE_HASH_MISMATCH', `CROSS_J_BOOK_REMOVAL_ACK_ROUTE_HASH_MISMATCH:order=${route.orderId}`);
  }
  const outputs: EntityInput[] = [];
  // The ACK carries the book owner's committed progress; it may be ahead of
  // this mirror when its fill notice is still in flight. Cancel from the
  // later of the two so neither the clear nor a dispute settles below what the book filled.
  // Of two equal steps the ACK's is taken, so amounts that differ from ours are refused.
  const cancelAtBookProgress = (): boolean => {
    const progress = (route.fillSeq ?? 0) >= (currentRoute.fillSeq ?? 0) ? route : currentRoute;
    const executed = getCrossJurisdictionExecutedAmounts(progress);
    return applySourceHubCrossJurisdictionFillProgress(env, newState, {
      orderId: route.orderId,
      ...(currentRoute.routeHash ? { routeHash: currentRoute.routeHash } : {}),
      fillSeq: progress.fillSeq ?? 0,
      cumulativeExecutionSourceAmount: executed.source,
      cumulativeExecutionTargetAmount: executed.target,
      cancelRemainder: true,
    }, outputs, options?.storageChanges ?? [], rejectFailure);
  };
  // A dispute waiting on this removal must be released even when the route
  // already settled: the ACK can race the close that retired the offer.
  const pendingDisputeRemovals = visible?.disputePrepare?.pendingOrderbookRemovalIds;
  if ((visible?.status ?? 'active') === 'dispute_preparing' && pendingDisputeRemovals?.includes(route.orderId)) {
    cancelAtBookProgress();
    const account = getEntityAccountForWrite(newState.accounts, entityTx.data.sourceAccountId);
    if (!account?.disputePrepare) throw new Error(`CROSS_J_BOOK_REMOVAL_WRITE_ACCOUNT_MISSING:${entityTx.data.sourceAccountId}`);
    applyEntityAccountEnvelopeUpdate(env, entityTx.data.sourceAccountId, account, {
      type: 'confirmDisputeBookRemoval',
      orderId: route.orderId,
    });
    addMessage(newState, `🌉 Cross-j dispute book removal confirmed ${route.orderId}`);
    const drafted = await draftPreparedDisputeStartIfReady(
      newState,
      entityTx.data.sourceAccountId,
      env,
      options?.storageChanges,
      true,
    );
    return { newState: drafted.newState, outputs: [...outputs, ...drafted.outputs], accountTxs: [] };
  }
  if (isCrossJurisdictionTerminalStatus(currentRoute.status)) {
    return { newState, outputs: [], accountTxs: [] };
  }
  if (!liveSourceOrderRoute(newState, entityTx.data.sourceAccountId, route.orderId)) {
    throw rejectFailure('CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING', `CROSS_J_BOOK_REMOVAL_ACK_SOURCE_STATE_MISSING:order=${route.orderId}:account=${entityTx.data.sourceAccountId}`);
  }
  markCrossJurisdictionBookAdmissionClosed(
    newState,
    route.source.entityId,
    route.orderId,
    entityTx.data.removedAt,
  );
  const applied = cancelAtBookProgress();
  addMessage(
    newState,
    applied
      ? `🌉 Cross-j book removal committed ${route.orderId}`
      : `🌉 Cross-j book removal already cleared ${route.orderId}`,
  );
  return { newState, outputs, accountTxs: [] };
};
