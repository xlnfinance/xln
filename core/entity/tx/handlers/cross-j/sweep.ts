import { isCrossJOpeningLate } from '../../../../extensions/cross-j/deadlines';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { EntityAccountInputWork } from '../../../consensus/account/canonical-worklist';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeOverlayRecord } from '../../../../types/account';
import {
  armCrossJurisdictionRoute,
  deleteCrossJurisdictionRoute,
  endCrossJurisdictionOpening,
  isCrossJurisdictionRouteNeeded,
  isOpeningRefusalUnread,
  isUnansweredHubOpening,
  openingAccountWork,
} from './route-lifetime';

type CrossJurisdictionSweepTx = Extract<EntityTx, { type: 'orderbookSweepCrossJurisdiction' }>;

/**
 * The wake of one order: forget it once it can open no more and nothing here names it. It never closes an order.
 * A half that never left ends the order now. One that is on its way goes out again instead: the wallet may have signed
 * it in time, so only its answer ends that order, never this clock.
 *
 * A permission ends with its day too. The Hub may never present the order, and then no answer would ever tell the person.
 */
export const handleOrderbookSweepCrossJurisdictionEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionSweepTx,
  mutableFrameState = false,
  storageChanges: RuntimeOverlayRecord[] = [],
): { newState: EntityState; outputs: EntityInput[]; accountInputWorks?: readonly EntityAccountInputWork[] } => {
  const { orderId } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const permission = newState.crossJurisdictionAuthorizations?.get(orderId);
  if (permission) {
    if (isCrossJOpeningLate(permission, newState.timestamp)) {
      return { newState, outputs: endCrossJurisdictionOpening(newState, orderId, 'too-late', undefined, storageChanges) };
    }
    armCrossJurisdictionRoute(newState, permission);
    return { newState, outputs: [] };
  }
  const route = newState.crossJurisdictionSwaps?.get(orderId);
  // A repeated wake of an order that is already forgotten.
  if (!route) return { newState, outputs: [] };
  const late = isCrossJOpeningLate(route, newState.timestamp);
  const unanswered = late && isUnansweredHubOpening(newState, route);
  const work = unanswered ? openingAccountWork(newState, route) : undefined;
  const outputs = unanswered && !work ? endCrossJurisdictionOpening(newState, orderId, 'too-late', undefined, storageChanges) : [];
  const current = newState.crossJurisdictionSwaps?.get(orderId) ?? route;
  if (late && !isOpeningRefusalUnread(newState, current) && !isCrossJurisdictionRouteNeeded(env, newState, current)) {
    deleteCrossJurisdictionRoute(newState, current);
    addMessage(newState, `🌉 Cross-j order ${orderId} forgotten`);
  } else {
    armCrossJurisdictionRoute(newState, current);
  }
  return { newState, outputs, ...(work ? { accountInputWorks: [work] } : {}) };
};
