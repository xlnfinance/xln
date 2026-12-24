import type {
  CrossJurisdictionOpeningRefusal,
  CrossJurisdictionPullBinding,
  CrossJurisdictionPullLeg,
  CrossJurisdictionRevealWitness,
  CrossJurisdictionSwapLeg,
  CrossJurisdictionSwapRoute,
  CrossJurisdictionSwapStatus,
} from '../cross-jurisdiction';
import type { AssertNever, FieldGap } from './coverage';

export const CROSS_JURISDICTION_SWAP_STATUSES = [
  'intent',
  'target_prepared',
  'resting',
  'partially_filled',
  'clear_requested',
  'clearing',
  'settled',
  'cancelled',
] as const satisfies readonly CrossJurisdictionSwapStatus[];

export const CROSS_J_OPENING_REFUSALS = [
  'no-permission',
  'too-late',
  'alone',
  'invalid',
  'no-money',
  'above-limit',
  'refused',
] as const satisfies readonly CrossJurisdictionOpeningRefusal[];

export const HASHABLE_CROSS_J_SWAP_LEG_FIELDS = [
  'jurisdiction',
  'entityId',
  'counterpartyEntityId',
  'tokenId',
  'amount',
] as const satisfies readonly (keyof CrossJurisdictionSwapLeg)[];

export const HASHABLE_CROSS_J_PULL_LEG_FIELDS = [
  'pullId',
  'tokenId',
  'amount',
  'signedAmount',
  'fullHash',
  'partialRoot',
] as const satisfies readonly (keyof CrossJurisdictionPullLeg)[];

export const HASHABLE_CROSS_J_PULL_BINDING_FIELDS = [
  'orderId',
  'routeHash',
  'leg',
] as const satisfies readonly (keyof CrossJurisdictionPullBinding)[];

const HASHABLE_CROSS_J_REVEAL_WITNESS_FIELDS = [
  'fillRatio',
  'fullSecret',
  'reveals',
] as const satisfies readonly (keyof CrossJurisdictionRevealWitness)[];

export const HASHABLE_CROSS_J_SWAP_ROUTE_FIELDS = [
  'orderId',
  'routeHash',
  'sourceSignerId',
  'sourceHubSignerId',
  'targetHubSignerId',
  'targetSignerId',
  'source',
  'target',
  'sourcePull',
  'targetPull',
  'fillSeq',
  'cumulativeFillRatio',
  'executionSourceAmount',
  'executionTargetAmount',
  'sourceRegistryFillRatio',
  'targetRegistryFillRatio',
  'sourceReveal',
  'status',
  'openingRefusal',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof CrossJurisdictionSwapRoute)[];

export type CrossJNestedFieldCoverage = [
  AssertNever<Exclude<CrossJurisdictionSwapStatus, (typeof CROSS_JURISDICTION_SWAP_STATUSES)[number]>>,
  AssertNever<Exclude<(typeof CROSS_JURISDICTION_SWAP_STATUSES)[number], CrossJurisdictionSwapStatus>>,
  AssertNever<Exclude<CrossJurisdictionOpeningRefusal, (typeof CROSS_J_OPENING_REFUSALS)[number]>>,
  AssertNever<FieldGap<CrossJurisdictionSwapLeg, typeof HASHABLE_CROSS_J_SWAP_LEG_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionPullLeg, typeof HASHABLE_CROSS_J_PULL_LEG_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionPullBinding, typeof HASHABLE_CROSS_J_PULL_BINDING_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionRevealWitness, typeof HASHABLE_CROSS_J_REVEAL_WITNESS_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionSwapRoute, typeof HASHABLE_CROSS_J_SWAP_ROUTE_FIELDS>>,
];
