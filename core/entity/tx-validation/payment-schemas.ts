import type { EntityTx } from '../../types/entity-tx';
import type { EntityTxDataSchema } from './fields';

export const ENTITY_TX_PAYMENT_SCHEMAS = {
  directPayment: {
    required: {
      targetEntityId: 'entityId', tokenId: 'tokenId', amount: 'bigint', route: 'entityIdArray',
      deliveryMode: 'string',
    },
    optional: { senderAmount: 'bigint', description: 'string', trustedGatewayEntityId: 'entityId' },
    literals: { deliveryMode: ['direct', 'trusted'] },
    refine: (data, code) => {
      const trusted = data['deliveryMode'] === 'trusted';
      const hasGateway = data['trustedGatewayEntityId'] !== undefined;
      if (trusted && !hasGateway) throw new Error(`${code}_TRUSTED_GATEWAY_REQUIRED`);
      if (!trusted && hasGateway) throw new Error(`${code}_DIRECT_GATEWAY_FORBIDDEN`);
      if (trusted !== (data['senderAmount'] !== undefined)) throw new Error(`${code}_SENDER_AMOUNT_INVALID`);
    },
  },
  resolveHtlcLock: {
    required: { counterpartyEntityId: 'entityId', lockId: 'string', secret: 'string' },
    optional: { description: 'string' },
  },
  crossPullClose: {
    required: { orderId: 'string', binary: 'string' },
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
} as const satisfies Partial<Record<EntityTx['type'], EntityTxDataSchema>>;
