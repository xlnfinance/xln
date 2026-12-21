import type { EntityTxDataSchema } from './fields';

export const ENTITY_TX_PAYMENT_SCHEMAS = {
  directPayment: {
    required: {
      targetEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint', route: 'entityIdArray',
      deliveryMode: 'string',
    },
    optional: { description: 'string', trustedGatewayEntityId: 'entityId' },
    literals: { deliveryMode: ['direct', 'trusted'] },
  },
  resolveHtlcLock: {
    required: { counterpartyEntityId: 'entityId', lockId: 'string', secret: 'string' },
    optional: { crossJurisdictionRouteId: 'string', description: 'string' },
  },
  crossPullClose: {
    required: { counterpartyEntityId: 'entityId', pullId: 'string', binary: 'string', proof: 'record' },
    optional: { route: 'record', description: 'string' },
  },
  requestCollateral: {
    required: {
      counterpartyEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint',
      feeAmount: 'bigint', policyVersion: 'integer',
    },
    optional: { feeTokenId: 'tokenId' },
  },
  prepareDispute: {
    required: { counterpartyEntityId: 'entityId' },
    optional: {
      description: 'string', minCooldownMs: 'integer', crossJurisdictionRouteId: 'string',
      starterInitialArguments: 'string',
    },
  },
  disputeStart: {
    required: { counterpartyEntityId: 'entityId' },
    // The counter commitment is derived from the higher-priority bilaterally
    // signed proof. A wire override is not Hanko-bound and must remain an
    // unknown field instead of becoming attacker-selected finalize evidence.
    optional: {
      crossJurisdictionRouteId: 'string', starterInitialArguments: 'string',
      description: 'string',
    },
  },
  disputeFinalize: {
    required: { counterpartyEntityId: 'entityId' },
    optional: { description: 'string' },
  },
  processHtlcTimeouts: { optional: { expiredLocks: 'array' } },
} as const satisfies Readonly<Record<string, EntityTxDataSchema>>;
