import type {
  CrossJurisdictionBookStatus,
  CrossJurisdictionCloseProof,
  CrossJurisdictionPullBinding,
  CrossJurisdictionPullLeg,
  CrossJurisdictionRevealWitness,
  CrossJurisdictionSwapLeg,
  CrossJurisdictionSwapRoute,
  CrossJurisdictionSwapStatus,
} from '../cross-jurisdiction';
import type { AssertNever, FieldGap } from './coverage';

export const CROSS_JURISDICTION_BOOK_STATUSES = [
  'admitted',
  'resolving',
  'closed',
] as const satisfies readonly CrossJurisdictionBookStatus[];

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
  'deadline',
] as const satisfies readonly (keyof CrossJurisdictionPullLeg)[];

export const HASHABLE_CROSS_J_CLOSE_PROOF_FIELDS = [
  'orderId',
  'routeHash',
  'sourcePullId',
  'targetPullId',
  'fillRatio',
  'cumulativeSourceAmount',
  'cumulativeTargetAmount',
  'binaryHash',
  'closeMode',
] as const satisfies readonly (keyof CrossJurisdictionCloseProof)[];

export const HASHABLE_CROSS_J_PULL_BINDING_FIELDS = [
  'orderId',
  'routeHash',
  'leg',
  'status',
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
  'sourceCloseProof',
  'targetCloseProof',
  'fillSeq',
  'cumulativeFillRatio',
  'executionSourceAmount',
  'executionTargetAmount',
  'sourceRegistryFillRatio',
  'targetRegistryFillRatio',
  'sourceReveal',
  'status',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof CrossJurisdictionSwapRoute)[];

export type CrossJNestedFieldCoverage = [
  AssertNever<Exclude<CrossJurisdictionBookStatus, (typeof CROSS_JURISDICTION_BOOK_STATUSES)[number]>>,
  AssertNever<Exclude<(typeof CROSS_JURISDICTION_BOOK_STATUSES)[number], CrossJurisdictionBookStatus>>,
  AssertNever<Exclude<CrossJurisdictionSwapStatus, (typeof CROSS_JURISDICTION_SWAP_STATUSES)[number]>>,
  AssertNever<Exclude<(typeof CROSS_JURISDICTION_SWAP_STATUSES)[number], CrossJurisdictionSwapStatus>>,
  AssertNever<FieldGap<CrossJurisdictionSwapLeg, typeof HASHABLE_CROSS_J_SWAP_LEG_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionPullLeg, typeof HASHABLE_CROSS_J_PULL_LEG_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionCloseProof, typeof HASHABLE_CROSS_J_CLOSE_PROOF_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionPullBinding, typeof HASHABLE_CROSS_J_PULL_BINDING_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionRevealWitness, typeof HASHABLE_CROSS_J_REVEAL_WITNESS_FIELDS>>,
  AssertNever<FieldGap<CrossJurisdictionSwapRoute, typeof HASHABLE_CROSS_J_SWAP_ROUTE_FIELDS>>,
];
