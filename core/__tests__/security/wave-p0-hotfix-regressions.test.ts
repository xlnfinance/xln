import { expect, test } from 'bun:test';
import {
  crossJurisdictionFillRatioAfter,
  projectCrossJurisdictionFill,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../extensions/cross-j';
import { extractCrossJurisdictionRouteFromTx } from '../../extensions/cross-j/boundary';
import { runtimeOutputRouteSigner } from '../../entity/auth/authorization';
import type { EntityState } from '../../entity/types';
import type { EntityTx } from '../../types/entity-tx';

test('crossJurisdictionFillRatioAfter floors uint16 so 1-lot dust never yields surplus payout', () => {
  const sourceUser = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const sourceHub = '0x2222222222222222222222222222222222222222222222222222222222222222';
  const targetHub = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const targetUser = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const route = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'order-floor-1',
    source: {
      entityId: sourceUser,
      counterpartyEntityId: sourceHub,
      jurisdiction: 'anvil-31337',
      tokenId: 1,
      amount: 100_000_000n,
      nonce: 1n,
      timelock: 1_800_000_000_000n,
    },
    target: {
      entityId: targetHub,
      counterpartyEntityId: targetUser,
      jurisdiction: 'anvil-31338',
      tokenId: 1,
      amount: 6_400_000_000_000n,
      nonce: 1n,
      timelock: 1_800_000_000_000n,
    },
    status: 'open',
    createdAt: 1_000,
    updatedAt: 1_000,
    fillSeq: 0,
    cumulativeFillRatio: 0,
  });

  // 1-lot trade of $0.064 USDT against a $6.4M target order must remain at fillRatio 0.
  const executedTarget = 64_000n;
  const ratio = crossJurisdictionFillRatioAfter(route, executedTarget);
  expect(ratio).toBe(0);
  expect(projectCrossJurisdictionFill(route.target.amount, ratio)).toBeLessThanOrEqual(executedTarget);

  // Even for a larger partial trade, target payout never exceeds executedTarget.
  const partialTarget = 123_456_789n;
  const partialRatio = crossJurisdictionFillRatioAfter(route, partialTarget);
  expect(projectCrossJurisdictionFill(route.target.amount, partialRatio)).toBeLessThanOrEqual(partialTarget);
});

test('extractCrossJurisdictionRouteFromTx and runtimeOutputRouteSigner ignore string[] payment routes', () => {
  const target = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const paymentTx: EntityTx = {
    type: 'directPayment',
    data: {
      targetEntityId: target,
      tokenId: 1,
      amount: 100n,
      route: [target],
      deliveryMode: 'direct',
    },
  };
  expect(extractCrossJurisdictionRouteFromTx(paymentTx)).toBeNull();

  const stubState = {
    entityId: target,
    crossJurisdictionSwaps: new Map(),
  } as EntityState;
  expect(() => runtimeOutputRouteSigner(stubState, paymentTx)).not.toThrow();
  expect(runtimeOutputRouteSigner(stubState, paymentTx)).toBeNull();
});
