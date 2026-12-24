import type { EntityTxDataSchema } from './fields';

const ROUTE = { required: { route: 'record' } } as const;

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
  },
  crossJurisdictionForceSiblingDispute: {
    required: { routeId: 'string', observedCounterpartyEntityId: 'string' },
  },
  orderbookSweepCrossJurisdiction: { required: { orderId: 'string' } },
  admitCrossJurisdictionBookOrder: { required: { orderId: 'string' } },
  removeCrossJurisdictionBookOrder: { required: { orderId: 'string' } },
} as const satisfies Readonly<Record<string, EntityTxDataSchema>>;
