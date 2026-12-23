import { isCrossJOpeningLate } from '../../../../extensions/cross-j/deadlines';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import {
  armCrossJurisdictionRoute,
  deleteCrossJurisdictionRoute,
  isCrossJurisdictionRouteNeeded,
} from './route-lifetime';

type CrossJurisdictionSweepTx = Extract<EntityTx, { type: 'orderbookSweepCrossJurisdiction' }>;

/** The wake of one order: forget it once it can open no more and nothing here names it. It never closes an order. */
export const handleOrderbookSweepCrossJurisdictionEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: CrossJurisdictionSweepTx,
  mutableFrameState = false,
): { newState: EntityState; outputs: EntityInput[] } => {
  const { orderId } = entityTx.data;
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const route = newState.crossJurisdictionSwaps?.get(orderId);
  // A repeated wake of an order that is already forgotten.
  if (!route) return { newState, outputs: [] };
  if (isCrossJOpeningLate(route, newState.timestamp) && !isCrossJurisdictionRouteNeeded(env, newState, route)) {
    deleteCrossJurisdictionRoute(newState, route);
    addMessage(newState, `🌉 Cross-j order ${orderId} forgotten`);
  } else {
    armCrossJurisdictionRoute(newState, route);
  }
  return { newState, outputs: [] };
};
