import { assertCrossJurisdictionSwapRoute } from '../../extensions/cross-j/route-shape';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../protocol/boundary-validation';
import type { AccountTx } from '../../types/account';
import type { AccountTxDataSchema } from './fields';

const requireCrossJLeg = (value: unknown, code: string): void => {
  if (value !== 'source' && value !== 'target') throw new Error(code);
};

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
  cross_pull_lock: {
    required: { leg: 'string', route: 'record' },
    check: (data, code) => {
      requireCrossJLeg(data['leg'], `${code}_LEG`);
      assertCrossJurisdictionSwapRoute(data['route'], `${code}_ROUTE`);
    },
  },
  cross_pull_close: {
    required: { pullId: 'boundedId', crossJurisdiction: 'record', binary: 'string' },
    optional: { executionAmount: 'bigint' },
    check: (data, code) => {
      const bindingCode = `${code}_CROSSJURISDICTION`;
      const binding = requireBoundaryRecord(data['crossJurisdiction'], bindingCode);
      requireExactBoundaryKeys(binding, ['orderId', 'routeHash', 'leg'], [], `${bindingCode}_FIELDS`);
      if (typeof binding['orderId'] !== 'string' || binding['orderId'].length === 0) {
        throw new Error(`${bindingCode}_ORDERID`);
      }
      if (typeof binding['routeHash'] !== 'string') throw new Error(`${bindingCode}_ROUTEHASH`);
      requireCrossJLeg(binding['leg'], `${bindingCode}_LEG`);
    },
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
} as const satisfies Partial<Record<AccountTx['type'], AccountTxDataSchema>>;
