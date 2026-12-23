import { expect, test } from 'bun:test';
import { assertCrossJurisdictionSwapRoute } from '../../../extensions/cross-j/route-shape';
import {
  buildPreparedCrossJurisdictionRoute,
  cloneCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
import { getCrossJurisdictionRouteRemainingAmounts } from '../../../extensions/cross-j/orderbook';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

// Shared literal route and hash with Rust cross_j_route_hash_parity.
const route = (): CrossJurisdictionSwapRoute => ({
  orderId: 'order-1',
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
  status: 'intent', createdAt: 1_000, updatedAt: 1_000,
});

const HASH = '0x7a2a9481720e5172dc58a022696838d89b744442444c8a75dc9cc8bcb2a42b99';

test('one ratio names the whole fill and an impossible ratio stops the engine', () => {
  const resting = { ...route(), status: 'resting' as const };
  const total = resting.source.amount;
  for (const [ratio, filled] of [[undefined, 0n], [0, 0n], [1, total / 65_535n], [65_535, total]] as const) {
    expect(getCrossJurisdictionRouteRemainingAmounts({ ...resting, ...(ratio === undefined ? {} : { cumulativeFillRatio: ratio }) }))
      .toMatchObject({ fillRatio: ratio ?? 0, filledSourceAmount: filled, sourceRemaining: total - filled });
  }
  for (const cumulativeFillRatio of [-1, 1.5, 65_536]) {
    expect(() => getCrossJurisdictionRouteRemainingAmounts({ ...resting, cumulativeFillRatio })).toThrow('CROSS_J_FILL_RATIO_INVALID');
  }
  expect(() => assertCrossJurisdictionSwapRoute({ ...complete(), status: 'settled', cumulativeFillRatio: 65_536 }, 'TEST_ROUTE'))
    .toThrow('TEST_ROUTE_cumulativeFillRatio');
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

test('TS and Rust sign the same terms: the shared route hash', () => {
  const baseline = withCanonicalCrossJurisdictionRouteHash(route());
  expect(baseline.routeHash).toBe(HASH);
  const { source, target } = route();
  const other = `0x${'ab'.repeat(32)}`;
  // Every term the user signs. Nothing else is on the order before it trades.
  const changed: Partial<CrossJurisdictionSwapRoute>[] = [
    { orderId: 'order-2' }, { createdAt: 1_001 },
    ...(['sourceSignerId', 'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId'] as const).map(field => ({ [field]: 'other' })),
    ...[{ jurisdiction: `stack:3:0x${'33'.repeat(20)}` }, { entityId: other }, { counterpartyEntityId: other }, { tokenId: 3 }, { amount: 1n }]
      .flatMap(change => [{ source: { ...source, ...change } }, { target: { ...target, ...change } }]),
  ];
  const hashes = changed.map(change => withCanonicalCrossJurisdictionRouteHash({ ...route(), ...change }).routeHash);
  expect(new Set([baseline.routeHash, ...hashes]).size).toBe(changed.length + 1);
  for (const change of changed) {
    expect(() => withCanonicalCrossJurisdictionRouteHash({ ...baseline, ...change })).toThrow('CROSS_J_ROUTE_HASH_MISMATCH');
  }
});

// Invariant: a route the boundary accepts keeps its hash after it is stored, and the
// hub that stored it can prepare it. A route that broke this stopped the hub's Runtime.
const IDENTITIES = [
  'orderId', 'sourceSignerId', 'sourceHubSignerId', 'targetHubSignerId', 'targetSignerId',
] as const;
const HOSTILE = [
  ' ', '\t', '\uFEFF', '\u0085', ' value', 'value ', 'value\uFEFF', 'va lue', '\u00C9', '\u212A', 'VALUE',
];
const complete = route;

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
  expect(buildPreparedCrossJurisdictionRoute(stored, { runtimeSeed: 'seed', now: 1_000 }).createdAt)
    .toBe(candidate.createdAt);
  return true;
};

test('every route the boundary accepts keeps its hash in storage and can be prepared', () => {
  expect(survivesStorage(complete())).toBe(true);
  for (const text of HOSTILE) {
    for (const field of IDENTITIES) survivesStorage({ ...complete(), [field]: text });
    for (const leg of ['source', 'target'] as const) {
      for (const value of [text, `${text}${route()[leg].jurisdiction}`, route()[leg].jurisdiction.replace('k', text)]) {
        survivesStorage({ ...complete(), [leg]: { ...route()[leg], jurisdiction: value } });
      }
    }
  }
});

test('route identities are visible ASCII, so both engines trim and fold them alike', () => {
  for (const text of HOSTILE.filter(value => value !== 'VALUE')) {
    for (const field of [...IDENTITIES, 'routeHash'] as const) {
      expect(() => assertCrossJurisdictionSwapRoute({ ...complete(), [field]: text }, 'TEST_ROUTE'))
        .toThrow(`TEST_ROUTE_${field}`);
    }
    expect(() => assertCrossJurisdictionSwapRoute({ ...complete(), source: { ...route().source, jurisdiction: text } }, 'TEST_ROUTE'))
      .toThrow('TEST_ROUTE_SOURCE_JURISDICTION');
  }
});

const closeProof = {
  orderId: 'order-1', routeHash: HASH, sourcePullId: HASH, targetPullId: HASH, fillRatio: 1,
  cumulativeSourceAmount: 1n, cumulativeTargetAmount: 1n, binaryHash: HASH, closeMode: 'pure_cancel' as const,
};
const reveal = { fillRatio: 1, fullSecret: HASH, reveals: [HASH, HASH, HASH, HASH] as [string, string, string, string] };

test('an intent states opening terms only', () => {
  // The route hash covers none of these, and a stored one stopped the hub when it swept the order.
  const progress = {
    fillSeq: 0, cumulativeFillRatio: 1, executionSourceAmount: 1n, executionTargetAmount: 1n,
    sourceCloseProof: closeProof, targetCloseProof: closeProof,
    sourceRegistryFillRatio: 1, targetRegistryFillRatio: 1, sourceReveal: reveal,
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
