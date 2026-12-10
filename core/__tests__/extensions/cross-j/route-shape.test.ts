import { expect, test } from 'bun:test';

import { assertCrossJurisdictionSwapRoute } from '../../../extensions/cross-j/route-shape';

const makeValidRoute = (overrides: Record<string, unknown> = {}) => ({
  orderId: 'order-1',
  makerEntityId: `0x${'1'.repeat(64)}`,
  hubEntityId: `0x${'2'.repeat(64)}`,
  source: {
    jurisdiction: 'j-src',
    entityId: `0x${'1'.repeat(64)}`,
    counterpartyEntityId: `0x${'2'.repeat(64)}`,
    tokenId: 1,
    amount: 1000n,
  },
  target: {
    jurisdiction: 'j-dst',
    entityId: `0x${'2'.repeat(64)}`,
    counterpartyEntityId: `0x${'1'.repeat(64)}`,
    tokenId: 2,
    amount: 2000n,
  },
  sourceDisputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
  targetDisputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
  status: 'resting',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  ...overrides,
});

test('assertCrossJurisdictionSwapRoute accepts a valid route with bounded fields', () => {
  assertCrossJurisdictionSwapRoute(
    makeValidRoute({
      cumulativeFillRatio: 0xffff,
      fillNumerator: 1n,
      fillDenominator: 2n,
      filledSourceAmount: 500n,
      priceTicks: 100n,
    }),
    'ROUTE',
  );
});

test('assertCrossJurisdictionSwapRoute rejects tokenId > uint16 max (65535) in legs and pulls', () => {
  expect(() =>
    assertCrossJurisdictionSwapRoute(
      makeValidRoute({
        source: {
          jurisdiction: 'j-src',
          entityId: `0x${'1'.repeat(64)}`,
          counterpartyEntityId: `0x${'2'.repeat(64)}`,
          tokenId: 65536,
          amount: 1000n,
        },
      }),
      'ROUTE',
    ),
  ).toThrow('ROUTE_SOURCE_TOKEN');

  expect(() =>
    assertCrossJurisdictionSwapRoute(
      makeValidRoute({
        sourcePull: {
          pullId: 'pull-1',
          tokenId: 70000,
          amount: 1000n,
          signedAmount: 1000n,
          fullHash: `0x${'a'.repeat(64)}`,
          partialRoot: `0x${'b'.repeat(64)}`,
          deadline: 1700001000,
        },
      }),
      'ROUTE',
    ),
  ).toThrow('ROUTE_SOURCE_PULL_TOKEN');
});

test('assertCrossJurisdictionSwapRoute rejects fillRatio > 0xffff in route, closeProof, registryRecord, and pendingReveal', () => {
  expect(() =>
    assertCrossJurisdictionSwapRoute(makeValidRoute({ cumulativeFillRatio: 0x10000 }), 'ROUTE'),
  ).toThrow('ROUTE_cumulativeFillRatio');

  expect(() =>
    assertCrossJurisdictionSwapRoute(
      makeValidRoute({
        sourceCloseProof: {
          orderId: 'order-1',
          routeHash: `0x${'a'.repeat(64)}`,
          sourcePullId: 'pull-1',
          targetPullId: 'pull-2',
          fillRatio: 0x10000,
          cumulativeSourceAmount: 100n,
          cumulativeTargetAmount: 200n,
          binaryHash: `0x${'c'.repeat(64)}`,
          closeMode: 'full',
        },
      }),
      'ROUTE',
    ),
  ).toThrow('ROUTE_SOURCE_CLOSE_RATIO');

  expect(() =>
    assertCrossJurisdictionSwapRoute(
      makeValidRoute({
        sourceRegistryRecord: { fillRatio: 0x10000, revealedAt: 1700000001 },
      }),
      'ROUTE',
    ),
  ).toThrow('ROUTE_SOURCE_REGISTRY_RATIO');

  expect(() =>
    assertCrossJurisdictionSwapRoute(
      makeValidRoute({
        pendingSourceRegistryReveal: {
          fillRatio: 0x10000,
          fullSecret: `0x${'d'.repeat(64)}`,
          reveals: [`0x${'1'.repeat(64)}`, `0x${'2'.repeat(64)}`, `0x${'3'.repeat(64)}`, `0x${'4'.repeat(64)}`],
        },
      }),
      'ROUTE',
    ),
  ).toThrow('ROUTE_PENDING_SOURCE_RATIO');
});

test('assertCrossJurisdictionSwapRoute rejects negative bigint amounts and non-positive fillDenominator', () => {
  expect(() =>
    assertCrossJurisdictionSwapRoute(makeValidRoute({ filledSourceAmount: -1n }), 'ROUTE'),
  ).toThrow('ROUTE_filledSourceAmount');

  expect(() =>
    assertCrossJurisdictionSwapRoute(makeValidRoute({ priceTicks: -5n }), 'ROUTE'),
  ).toThrow('ROUTE_priceTicks');

  expect(() =>
    assertCrossJurisdictionSwapRoute(makeValidRoute({ fillDenominator: 0n }), 'ROUTE'),
  ).toThrow('ROUTE_fillDenominator');

  expect(() =>
    assertCrossJurisdictionSwapRoute(makeValidRoute({ fillDenominator: -2n }), 'ROUTE'),
  ).toThrow('ROUTE_fillDenominator');
});
