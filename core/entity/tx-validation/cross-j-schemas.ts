import type { EntityTx } from '../../types/entity-tx';
import { assertCrossJurisdictionSwapRoute } from '../../extensions/cross-j/route-shape';
import { requireCrossJurisdictionOpeningRefusal } from '../../extensions/cross-j/status';
import type { EntityTxDataSchema } from './fields';

const ROUTE = {
  required: { route: 'record' },
  refine: (data, code) => assertCrossJurisdictionSwapRoute(data['route'], `${code}_ROUTE`),
} as const satisfies EntityTxDataSchema;

export const ENTITY_TX_CROSS_J_SCHEMAS = {
  registerCrossJurisdictionSwap: ROUTE,
  prepareCrossJurisdictionSwap: ROUTE,
  crossJurisdictionFillNotice: {
    required: { orderId: 'string', fillSeq: 'integer', cumulativeExecutionSourceAmount: 'bigint', cumulativeExecutionTargetAmount: 'bigint' },
    optional: { cancelRemainder: 'boolean' },
  },
  requestCrossJurisdictionClear: {
    required: { orderId: 'string' },
    optional: { cancelRemainder: 'boolean', openingRefusal: 'string' },
    refine: ({ openingRefusal }, code) => {
      if (openingRefusal !== undefined) requireCrossJurisdictionOpeningRefusal(openingRefusal, `${code}_openingRefusal`);
    },
  },
  crossJurisdictionForceSiblingDispute: {
    required: { routeId: 'string', observedCounterpartyEntityId: 'string' },
  },
  orderbookSweepCrossJurisdiction: { required: { orderId: 'string' } },
  admitCrossJurisdictionBookOrder: { required: { orderId: 'string' } },
  removeCrossJurisdictionBookOrder: { required: { orderId: 'string' } },
} as const satisfies Partial<Record<EntityTx['type'], EntityTxDataSchema>>;
