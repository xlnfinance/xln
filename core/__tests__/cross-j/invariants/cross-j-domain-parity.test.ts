import { expect, test } from 'bun:test';
import { assertCrossJurisdictionSwapRoute } from '../../../extensions/cross-j/route-shape';
import { withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { getCrossJurisdictionRouteRemainingAmounts } from '../../../extensions/cross-j/orderbook';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

// Shared literal route/hash with Rust cross_j_route_hash_parity. The user's
// authorization commits both leg jurisdictions and the independent domain;
// changing a domain while retaining that hash must fail before admission.
const route = (): CrossJurisdictionSwapRoute => ({
  orderId: 'order-1', makerEntityId: '0x2222222222222222222222222222222222222222222222222222222222222222', hubEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
  sourceSignerId: 'source-user-signer', sourceHubSignerId: 'source-hub-signer',
  targetHubSignerId: 'target-hub-signer', targetSignerId: 'target-user-signer',
  source: {
    jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
    entityId: '0x2222222222222222222222222222222222222222222222222222222222222222', counterpartyEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111', tokenId: 2,
    amount: 1_000_000_000_000_000_000n,
  },
  target: {
    jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
    entityId: '0x3333333333333333333333333333333333333333333333333333333333333333', counterpartyEntityId: '0x4444444444444444444444444444444444444444444444444444444444444444', tokenId: 1,
    amount: 2_000_000n,
  },
  sourceDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
  targetDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
  status: 'intent', createdAt: 1_000, updatedAt: 1_000, expiresAt: 61_000,
});

const SOURCE = 'stack:999:0x9999999999999999999999999999999999999999';
const TARGET = 'stack:888:0x8888888888888888888888888888888888888888';
const HASH = '0x791d0fcfccc414f5d5d28d129fb1a0573243e72cfb5ca69829f92b4c3c081069';

test('market requires exact progress for each nonzero claim', () => {
  const resting = { ...route(), status: 'resting' as const };
  for (const name of ['claimedRatio', 'cumulativeFillRatio', 'filledSourceAmount', 'filledTargetAmount', 'sourceClaimed', 'targetClaimed']) {
    const ratio = name.endsWith('Ratio');
    expect(getCrossJurisdictionRouteRemainingAmounts({ ...resting, [name]: ratio ? 0 : 0n }).fillRatio).toBe(0);
    expect(() => getCrossJurisdictionRouteRemainingAmounts({ ...resting, [name]: ratio ? 1 : 1n }))
      .toThrow('CROSS_J_EXACT_FILL_RATIO_REQUIRED');
  }
});

test('committed cross-j routes retain exact execution amounts at the boundary', () => {
  const committed = {
    ...route(), status: 'settled' as const,
    executionSourceAmount: 999_000_000_000_000_000n, executionTargetAmount: 2_000_000n,
  };
  expect(() => assertCrossJurisdictionSwapRoute(committed, 'TEST_ROUTE')).not.toThrow();
  for (const field of ['executionSourceAmount', 'executionTargetAmount']) {
    expect(() => assertCrossJurisdictionSwapRoute({ ...committed, [field]: '2000000' }, 'TEST_ROUTE')).toThrow();
  }
  expect(() => assertCrossJurisdictionSwapRoute({ ...committed, executionUnknown: 1n }, 'TEST_ROUTE')).toThrow('extra=executionUnknown');
});

test('cross-j domain overrides preserve the TS/Rust signed route hash', () => {
  const baseline = withCanonicalCrossJurisdictionRouteHash(route());
  expect(baseline.routeHash).toBe('0x64af903419431eedc0dcba34221c1f60cdb004beba15f258c50f4c9a96eb7538');
  const domain = {
    protocol: 'xln-cross-j' as const, hashSchema: 'route-domain' as const,
    sourceStackId: SOURCE, targetStackId: TARGET,
    sourceAssetRef: `${baseline.source.jurisdiction}:2`,
    targetAssetRef: `${baseline.target.jurisdiction}:1`,
  };
  const supplied = { ...route(), domain, routeHash: HASH };
  assertCrossJurisdictionSwapRoute(supplied, 'TEST_ROUTE');
  const canonical = withCanonicalCrossJurisdictionRouteHash(supplied);
  expect(canonical.routeHash).toBe(HASH);
  expect(canonical.domain).toEqual(domain);
  expect(canonical.source).toEqual(baseline.source);
  expect(canonical.target).toEqual(baseline.target);
  expect(withCanonicalCrossJurisdictionRouteHash({
    ...supplied, domain: { ...domain, sourceStackId: SOURCE.toUpperCase() },
  }).routeHash).toBe(HASH);
  expect(() => withCanonicalCrossJurisdictionRouteHash({
    ...supplied, routeHash: baseline.routeHash,
  })).toThrow('CROSS_J_ROUTE_HASH_MISMATCH');
});

test('explicit malformed domain addresses cannot hash as absent authorization', () => {
  const baseline = withCanonicalCrossJurisdictionRouteHash(route());
  for (const field of ['sourceEntityRegistryAddress', 'targetEntityRegistryAddress', 'sourceClauseEvaluatorAddress', 'targetClauseEvaluatorAddress']) {
    for (const value of ['invalid', '', null, 1]) {
      expect(() => withCanonicalCrossJurisdictionRouteHash({
        ...baseline, domain: { ...baseline.domain, [field]: value },
      })).toThrow('CROSS_J_DOMAIN_ADDRESS_INVALID');
    }
  }
});

test('a route is refused when the text its hash commits has outer white space', () => {
  // A hub stored such a route trimmed, so its next hash differed and stopped the Runtime.
  const supplied = { ...route(), venueId: 'venue', bookHubSignerId: 'book', routeHash: HASH };
  expect(() => assertCrossJurisdictionSwapRoute(supplied, 'TEST_ROUTE')).not.toThrow();
  for (const field of [
    'orderId', 'makerEntityId', 'hubEntityId', 'routeHash', 'venueId', 'sourceSignerId',
    'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId', 'bookHubSignerId',
  ] as const) {
    for (const padded of [` ${supplied[field]}`, `${supplied[field]}\uFEFF`]) {
      expect(() => assertCrossJurisdictionSwapRoute({ ...supplied, [field]: padded }, 'TEST_ROUTE'))
        .toThrow(`TEST_ROUTE_${field}`);
    }
  }
});
