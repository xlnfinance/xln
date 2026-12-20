import { expect, test } from 'bun:test';
import { assertCrossJurisdictionSwapRoute } from '../../../extensions/cross-j/route-shape';
import {
  buildPreparedCrossJurisdictionRoute,
  cloneCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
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

// Invariant: a route the boundary accepts keeps its hash after it is stored, and the
// hub that stored it can prepare it. A route that broke this stopped the hub's Runtime.
const domain = {
  protocol: 'xln-cross-j' as const, hashSchema: 'route-domain' as const,
  sourceStackId: SOURCE, targetStackId: TARGET,
  sourceAssetRef: `${SOURCE}:2`, targetAssetRef: `${TARGET}:1`,
  sourceEntityRegistryAddress: `0x${'11'.repeat(20)}`, targetEntityRegistryAddress: `0x${'22'.repeat(20)}`,
  sourceClauseEvaluatorAddress: `0x${'33'.repeat(20)}`, targetClauseEvaluatorAddress: `0x${'44'.repeat(20)}`,
};
const timePolicy = {
  runtimeClock: 'unix_ms' as const, settlementClock: 'unix_seconds' as const,
  deadlineConversion: 'floor_ms_to_unix_seconds' as const, finalityPolicy: 'absolute_pull_deadlines' as const,
};
const IDENTITIES = [
  'orderId', 'makerEntityId', 'hubEntityId', 'bookOwnerEntityId', 'venueId', 'sourceSignerId',
  'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId', 'bookHubSignerId',
] as const;
const HOSTILE = [
  ' ', '\t', '\uFEFF', '\u0085', ' value', 'value ', 'value\uFEFF', 'va lue', '\u00C9', '\u212A', 'VALUE',
];
const complete = (): CrossJurisdictionSwapRoute => ({
  ...route(), domain, timePolicy: { ...timePolicy, runtimeExpiresAtMs: 61_000 },
  venueId: 'venue', bookHubSignerId: 'book', bookOwnerEntityId: route().hubEntityId,
});

const survivesStorage = (candidate: CrossJurisdictionSwapRoute): boolean => {
  let stored: CrossJurisdictionSwapRoute;
  try {
    assertCrossJurisdictionSwapRoute(candidate, 'TEST_ROUTE');
    stored = cloneCrossJurisdictionRoute(withCanonicalCrossJurisdictionRouteHash(candidate));
  } catch {
    return false;
  }
  assertCrossJurisdictionSwapRoute(stored, 'TEST_ROUTE');
  const again = cloneCrossJurisdictionRoute(withCanonicalCrossJurisdictionRouteHash(stored));
  expect(again).toEqual(stored);
  expect(buildPreparedCrossJurisdictionRoute(stored, { runtimeSeed: 'seed', now: 1_000 }).expiresAt)
    .toBe(candidate.expiresAt as number);
  return true;
};

test('every route the boundary accepts keeps its hash in storage and can be prepared', () => {
  expect(survivesStorage(complete())).toBe(true);
  for (const text of HOSTILE) {
    for (const field of IDENTITIES) survivesStorage({ ...complete(), [field]: text });
    for (const field of Object.keys(domain)) {
      survivesStorage({ ...complete(), domain: { ...domain, [field]: text } });
    }
    for (const leg of ['source', 'target'] as const) {
      for (const value of [text, `${text}${route()[leg].jurisdiction}`, route()[leg].jurisdiction.replace('k', text)]) {
        survivesStorage({ ...complete(), [leg]: { ...route()[leg], jurisdiction: value } });
      }
    }
  }
  for (const runtimeExpiresAtMs of [0, 1, 60_999, 61_001, 900_000]) {
    survivesStorage({ ...complete(), timePolicy: { ...timePolicy, runtimeExpiresAtMs } });
  }
});

test('route identities are visible ASCII, so both engines trim and fold them alike', () => {
  for (const text of HOSTILE.filter(value => value !== 'VALUE')) {
    for (const field of [...IDENTITIES, 'routeHash'] as const) {
      expect(() => assertCrossJurisdictionSwapRoute({ ...complete(), [field]: text }, 'TEST_ROUTE'))
        .toThrow(`TEST_ROUTE_${field}`);
    }
    for (const field of Object.keys(domain).slice(2)) {
      expect(() => assertCrossJurisdictionSwapRoute({ ...complete(), domain: { ...domain, [field]: text } }, 'TEST_ROUTE'))
        .toThrow(`TEST_ROUTE_DOMAIN_${field}`);
    }
    expect(() => assertCrossJurisdictionSwapRoute({ ...complete(), source: { ...route().source, jurisdiction: text } }, 'TEST_ROUTE'))
      .toThrow('TEST_ROUTE_SOURCE_JURISDICTION');
  }
});

test('a route has one expiry and keeps its memo as written', () => {
  for (const runtimeExpiresAtMs of [0, 60_999, 61_001]) {
    expect(() => assertCrossJurisdictionSwapRoute(
      { ...complete(), timePolicy: { ...timePolicy, runtimeExpiresAtMs } }, 'TEST_ROUTE',
    )).toThrow('TEST_ROUTE_TIME_EXPIRES');
  }
  for (const memo of [' rent', ' ']) {
    expect(cloneCrossJurisdictionRoute({ ...complete(), memo, error: memo })).toMatchObject({ memo, error: memo });
  }
});

const closeProof = {
  orderId: 'order-1', routeHash: HASH, sourcePullId: HASH, targetPullId: HASH, fillRatio: 1,
  cumulativeSourceAmount: 1n, cumulativeTargetAmount: 1n, binaryHash: HASH, closeMode: 'pure_cancel' as const,
};
const reveal = { fillRatio: 1, fullSecret: HASH, reveals: [HASH, HASH, HASH, HASH] as [string, string, string, string] };
const record = { fillRatio: 1, revealedAt: 1 };

test('an intent states opening terms only', () => {
  // The route hash covers none of these, and a stored one stopped the hub at its expiry sweep.
  const progress = {
    fillSeq: 0, cumulativeFillRatio: 1, fillNumerator: 1n, fillDenominator: 1n, filledSourceAmount: 1n,
    filledTargetAmount: 1n, executionSourceAmount: 1n, executionTargetAmount: 1n, claimedRatio: 1,
    sourceClaimed: 1n, targetClaimed: 1n, sourceCloseProof: closeProof, targetCloseProof: closeProof,
    pendingClearRequestedAt: 1, sourceRegistryFillRatio: 1, targetRegistryFillRatio: 1,
    sourceRegistryRecord: record, targetRegistryRecord: record, pendingSourceRegistryReveal: reveal,
    pendingTargetRegistryReveal: reveal, settledAt: 1,
  };
  for (const [field, value] of Object.entries(progress)) {
    const supplied = { ...complete(), [field]: value };
    expect(() => assertCrossJurisdictionSwapRoute(supplied, 'TEST_ROUTE')).toThrow(`TEST_ROUTE_INTENT_${field}`);
    expect(() => assertCrossJurisdictionSwapRoute({ ...supplied, status: 'settled' }, 'TEST_ROUTE')).not.toThrow();
  }
});

test('a close proof ratio above the protocol maximum is refused at the boundary', () => {
  const settled = (fillRatio: number) => ({
    ...complete(), status: 'settled' as const, sourceCloseProof: { ...closeProof, fillRatio },
  });
  expect(() => assertCrossJurisdictionSwapRoute(settled(65_535), 'TEST_ROUTE')).not.toThrow();
  expect(() => assertCrossJurisdictionSwapRoute(settled(65_536), 'TEST_ROUTE')).toThrow('TEST_ROUTE_SOURCE_CLOSE_RATIO');
});

test('a leg names its stack in one spelling', () => {
  const address = `0x${'ab'.repeat(20)}`;
  const leg = (jurisdiction: string) => ({ ...complete(), source: { ...route().source, jurisdiction } });
  for (const jurisdiction of [`stack:1:${address}`, `stack:${Number.MAX_SAFE_INTEGER}:${address}`]) {
    expect(() => assertCrossJurisdictionSwapRoute(leg(jurisdiction), 'TEST_ROUTE')).not.toThrow();
  }
  for (const jurisdiction of [
    'foo', 'stack:1', `stack:0:${address}`, `stack:01:${address}`, `stack:+1:${address}`, `stack::${address}`,
    `STACK:1:${address}`, `stack:1:0x${'AB'.repeat(20)}`, `stack:9007199254740992:${address}`, `stack:1:${address}0`,
  ]) {
    expect(() => assertCrossJurisdictionSwapRoute(leg(jurisdiction), 'TEST_ROUTE')).toThrow('TEST_ROUTE_SOURCE_JURISDICTION');
  }
});
