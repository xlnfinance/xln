import type { AccountTxDataSchema } from './fields';

export const ACCOUNT_TX_PAYMENT_SCHEMAS = {
  direct_payment: {
    required: {
      tokenId: 'tokenId', amount: 'bigint', route: 'entityIdArray', deliveryMode: 'string',
      fromEntityId: 'entityId', toEntityId: 'entityId',
    },
    optional: {
      forwardAmount: 'bigint', description: 'string', trustedGatewayEntityId: 'entityId',
    },
    literals: { deliveryMode: ['direct', 'trusted'] },
  },
  add_delta: { required: { tokenId: 'tokenId' } },
  set_credit_limit: { required: { tokenId: 'tokenId', amount: 'bigint' } },
  request_collateral: {
    required: {
      tokenId: 'tokenId', amount: 'bigint', feeAmount: 'bigint', policyVersion: 'integer',
    },
    optional: { feeTokenId: 'tokenId' },
  },
  rebalance_refund: {
    required: {
      requestId: 'boundedId', requestTokenId: 'tokenId', amount: 'bigint', reason: 'string',
    },
    literals: { reason: ['policy_mismatch', 'timeout', 'fee_too_low', 'manual'] },
  },
  rebalance_policy: {
    optional: { noticePeriodSeconds: 'integer' },
    required: {
      tokenId: 'tokenId', policyVersion: 'integer', baseFee: 'bigint',
      liquidityFeeBps: 'bigint', gasFee: 'bigint',
    },
  },
  cross_pull_lock: { required: { leg: 'string', route: 'record' } },
  cross_pull_close: {
    required: { pullId: 'boundedId', crossJurisdiction: 'record', binary: 'string' },
    optional: { executionAmount: 'bigint' },
  },
  swap_offer: {
    required: {
      offerId: 'string', giveTokenId: 'tokenId', giveTokenDecimals: 'integer', giveAmount: 'bigint',
      wantTokenId: 'tokenId', wantTokenDecimals: 'integer', wantAmount: 'bigint', maxFee: 'bigint',
      minNetReceive: 'bigint',
    },
    optional: { priceTicks: 'bigint', timeInForce: 'integer' },
    literals: { timeInForce: [0, 1, 2] },
  },
  swap_cancel_request: { required: { offerId: 'offerId' } },
  swap_resolve: {
    required: {
      offerId: 'offerId', giveTokenId: 'tokenId', wantTokenId: 'tokenId',
      expectedRestingGiveAmount: 'bigint', giveAmount: 'bigint', wantAmount: 'bigint',
      feeAmount: 'bigint', cancelRemainder: 'boolean',
    },
    optional: { comment: 'string' },
  },
} as const satisfies Readonly<Record<string, AccountTxDataSchema>>;
