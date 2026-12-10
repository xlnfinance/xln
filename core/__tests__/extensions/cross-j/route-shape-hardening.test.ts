import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertCrossJurisdictionSwapRoute } from '../../../extensions/cross-j/route-shape';

const makeValidRoute = (overrides: Record<string, unknown> = {}) => ({
  orderId: 'ord-1',
  makerEntityId: '0x1111',
  hubEntityId: '0x2222',
  source: {
    jurisdiction: 'evm:1',
    entityId: '0x1111',
    counterpartyEntityId: '0x2222',
    tokenId: 1,
    amount: 1000n,
  },
  target: {
    jurisdiction: 'evm:10',
    entityId: '0x2222',
    counterpartyEntityId: '0x1111',
    tokenId: 2,
    amount: 2000n,
  },
  sourceDisputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
  targetDisputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
  status: 'resting',
  createdAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

describe('assertCrossJurisdictionSwapRoute hardening', () => {
  it('accepts a valid route with dense pending reveals and exact fill fractions', () => {
    assert.doesNotThrow(() =>
      assertCrossJurisdictionSwapRoute(
        makeValidRoute({
          fillNumerator: 1n,
          fillDenominator: 2n,
          filledSourceAmount: 500n,
          pendingSourceRegistryReveal: {
            fillRatio: 8,
            fullSecret: '0xsec',
            reveals: ['0xa', '0xb', '0xc', '0xd'],
          },
        }),
        'ROUTE',
      ),
    );
  });

  it('rejects sparse arrays in pendingSourceRegistryReveal and pendingTargetRegistryReveal', () => {
    const sparseReveals = new Array<string>(4);
    assert.throws(
      () =>
        assertCrossJurisdictionSwapRoute(
          makeValidRoute({
            pendingSourceRegistryReveal: {
              fillRatio: 1,
              fullSecret: '0xsec',
              reveals: sparseReveals,
            },
          }),
          'ROUTE',
        ),
      /ROUTE_PENDING_SOURCE_REVEAL_0/,
    );

    const partialSparse = ['0xa', '0xb', , '0xd'];
    assert.throws(
      () =>
        assertCrossJurisdictionSwapRoute(
          makeValidRoute({
            pendingTargetRegistryReveal: {
              fillRatio: 1,
              fullSecret: '0xsec',
              reveals: partialSparse,
            },
          }),
          'ROUTE',
        ),
      /ROUTE_PENDING_TARGET_REVEAL_2/,
    );
  });

  it('rejects negative bigint amounts, zero fillDenominator, and fillNumerator > fillDenominator', () => {
    assert.throws(
      () => assertCrossJurisdictionSwapRoute(makeValidRoute({ filledSourceAmount: -1n }), 'ROUTE'),
      /ROUTE_filledSourceAmount/,
    );
    assert.throws(
      () => assertCrossJurisdictionSwapRoute(makeValidRoute({ priceTicks: -5n }), 'ROUTE'),
      /ROUTE_priceTicks/,
    );
    assert.throws(
      () => assertCrossJurisdictionSwapRoute(makeValidRoute({ fillDenominator: 0n }), 'ROUTE'),
      /ROUTE_fillDenominator/,
    );
    assert.throws(
      () => assertCrossJurisdictionSwapRoute(makeValidRoute({ fillNumerator: 3n, fillDenominator: 2n }), 'ROUTE'),
      /ROUTE_fillNumerator/,
    );
  });

  it('ignores prototype-polluted optional fields on route records', () => {
    const valid = makeValidRoute();
    const withProto = Object.assign(Object.create({ riskMode: 'invalid_mode' }), valid);
    assert.throws(() => assertCrossJurisdictionSwapRoute(withProto, 'ROUTE'));
  });
});
