import {
  isCrossJurisdictionRouteExpired,
  isCrossJurisdictionTerminalStatus,
} from '../../../../extensions/cross-j/index';
import { crossJRouteEnd } from '../../../../extensions/cross-j/deadlines';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import type { AccountTxTarget } from '../account';
import { normalizeEntityRef } from '../../account-key';
import { handleRequestCrossJurisdictionClearEntityTx } from './clear';
import {
  armCrossJurisdictionRoute,
  deleteCrossJurisdictionRoute,
  isCrossJurisdictionRouteNeeded,
} from './route-lifetime';

type CrossJurisdictionSweepTx = Extract<EntityTx, { type: 'orderbookSweepCrossJurisdiction' }>;

type CrossJurisdictionSweepResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs?: AccountTxTarget[];
};

/** The wake of one order: close it after its expiry, and forget it after its end. */
export const handleOrderbookSweepCrossJurisdictionEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionSweepTx,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
): CrossJurisdictionSweepResult => {
  const { orderId } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const now = newState.timestamp;
  const route = newState.crossJurisdictionSwaps?.get(orderId);
  // A repeated wake of an order that is already forgotten.
  if (!route) return { newState, outputs: [] };

  if (now >= crossJRouteEnd(route) && !isCrossJurisdictionRouteNeeded(env, newState, route)) {
    deleteCrossJurisdictionRoute(newState, route);
    addMessage(newState, `🌉 Cross-j order ${orderId} forgotten`);
    return { newState, outputs: [] };
  }
  armCrossJurisdictionRoute(newState, route);
  // Only the source Hub closes, and an intent without Pulls has nothing to close.
  if (
    isCrossJurisdictionTerminalStatus(route.status)
    || !isCrossJurisdictionRouteExpired(route, now)
    || normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(newState.entityId)
    || !route.sourcePull
    || !route.targetPull
  ) return { newState, outputs: [] };
  return handleRequestCrossJurisdictionClearEntityTx(
    env,
    newState,
    { type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true } },
    storageChanges,
    true,
  );
};
