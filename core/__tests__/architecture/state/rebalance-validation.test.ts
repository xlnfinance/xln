import { expect, test } from 'bun:test';

import {
  validateRequestedRebalanceAmounts,
  validateRequestedRebalanceFeeState,
} from '../../../account/validation/rebalance-validation';
import { TOKENS } from '../../../config/constants';

const validFeeState = {
  feeTokenId: 1,
  feePaidUpfront: 100n,
  requestedAmount: 5000n,
  policyVersion: 1,
  requestedAt: 1700000000000,
  requestedByLeft: true,
};

test('validateRequestedRebalanceAmounts accepts valid tokenId and non-negative bigint amounts', () => {
  expect(() =>
    validateRequestedRebalanceAmounts(new Map([[1, 0n], [2, 1000n]]), 'rebalance.amounts'),
  ).not.toThrow();
});

test('validateRequestedRebalanceAmounts rejects invalid tokenIds and negative amounts', () => {
  expect(() =>
    validateRequestedRebalanceAmounts(new Map([[0, 100n]]), 'rebalance.amounts'),
  ).toThrow('invalid tokenId');
  expect(() =>
    validateRequestedRebalanceAmounts(new Map([[TOKENS.MAX_TOKEN_ID + 1, 100n]]), 'rebalance.amounts'),
  ).toThrow('invalid tokenId');
  expect(() =>
    validateRequestedRebalanceAmounts(new Map([[1, -1n]]), 'rebalance.amounts'),
  ).toThrow('must be non-negative');
});

test('validateRequestedRebalanceFeeState accepts valid fee state entries', () => {
  expect(() =>
    validateRequestedRebalanceFeeState(new Map([[1, validFeeState]]), 'rebalance.feeState'),
  ).not.toThrow();
});

test('validateRequestedRebalanceFeeState rejects invalid tokenId, negative bigints, invalid ints, and extra fields', () => {
  expect(() =>
    validateRequestedRebalanceFeeState(new Map([[0, validFeeState]]), 'rebalance.feeState'),
  ).toThrow('invalid tokenId');
  expect(() =>
    validateRequestedRebalanceFeeState(
      new Map([[1, { ...validFeeState, feeTokenId: TOKENS.MAX_TOKEN_ID + 1 }]]),
      'rebalance.feeState',
    ),
  ).toThrow('feeTokenId is invalid');
  expect(() =>
    validateRequestedRebalanceFeeState(
      new Map([[1, { ...validFeeState, feePaidUpfront: -1n }]]),
      'rebalance.feeState',
    ),
  ).toThrow('feePaidUpfront must be non-negative bigint');
  expect(() =>
    validateRequestedRebalanceFeeState(
      new Map([[1, { ...validFeeState, requestedAmount: -5n }]]),
      'rebalance.feeState',
    ),
  ).toThrow('requestedAmount must be non-negative bigint');
  expect(() =>
    validateRequestedRebalanceFeeState(
      new Map([[1, { ...validFeeState, policyVersion: 0 }]]),
      'rebalance.feeState',
    ),
  ).toThrow('policyVersion is invalid');
  expect(() =>
    validateRequestedRebalanceFeeState(
      new Map([[1, { ...validFeeState, requestedAt: -1 }]]),
      'rebalance.feeState',
    ),
  ).toThrow('requestedAt is invalid');
  expect(() =>
    validateRequestedRebalanceFeeState(
      new Map([[1, { ...validFeeState, injected: true }]]),
      'rebalance.feeState',
    ),
  ).toThrow('unexpected fields');
});
