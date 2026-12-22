// Only statuses with a live production writer belong here. The pre-book lock
// states and the per-leg claimed states were vestigial: every real terminal
// transition is driven by the Hub-authored atomic Account close or by dispute
// finality, never by a per-leg claim flag.
export type CrossJurisdictionSwapStatus =
  | 'intent'
  | 'target_prepared'
  | 'resting'
  | 'partially_filled'
  | 'clear_requested'
  | 'clearing'
  | 'settled'
  | 'cancelled'
  | 'expired';

export interface CrossJurisdictionSwapLeg {
  jurisdiction: string;
  entityId: string;
  counterpartyEntityId: string;
  tokenId: number;
  amount: bigint;
}

export interface CrossJurisdictionPullLeg {
  pullId: string;
  tokenId: number;
  amount: bigint;
  signedAmount: bigint;
  deadline: number;
  fullHash: string;
  partialRoot: string;
}

/** What opens a hash ladder at one ratio: the full secret at 65535, four nibble nodes below it. */
export interface CrossJurisdictionRevealWitness {
  fillRatio: number;
  fullSecret: string;
  reveals: [string, string, string, string];
}

interface CrossJurisdictionDisputeConfig {
  leftResponseSeconds: number;
  rightResponseSeconds: number;
}

type CrossJurisdictionBookLeg = 'source' | 'target';

export type CrossJurisdictionBookStatus =
  | 'pending'
  | 'admitted'
  | 'resolving'
  | 'closed';

export interface CrossJurisdictionCloseProof {
  orderId: string;
  routeHash: string;
  sourcePullId: string;
  targetPullId: string;
  fillRatio: number;
  cumulativeSourceAmount: bigint;
  cumulativeTargetAmount: bigint;
  binaryHash: string;
  closeMode: 'full' | 'partial_cancel_remainder' | 'pure_cancel';
}

export interface CrossJurisdictionRouteDomain {
  protocol: 'xln-cross-j';
  hashSchema: 'route-domain';
  sourceStackId: string;
  targetStackId: string;
  sourceEntityRegistryAddress?: string;
  targetEntityRegistryAddress?: string;
  sourceClauseEvaluatorAddress?: string;
  targetClauseEvaluatorAddress?: string;
  sourceAssetRef: string;
  targetAssetRef: string;
}

export interface CrossJurisdictionTimePolicy {
  runtimeClock: 'unix_ms';
  settlementClock: 'unix_seconds';
  deadlineConversion: 'floor_ms_to_unix_seconds';
  runtimeExpiresAtMs: number;
  finalityPolicy: 'absolute_pull_deadlines';
}

/** Opening-time binding of a pull to its route; fill progress never reaches it. */
export interface CrossJurisdictionPullBinding {
  orderId: string;
  routeHash: string;
  leg: CrossJurisdictionBookLeg;
  status?: CrossJurisdictionSwapStatus;
}

export interface CrossJurisdictionBookAdmission {
  orderId: string;
  routeHash: string;
  sourceEntityId: string;
  bookOwnerEntityId: string;
  status: CrossJurisdictionBookStatus;
  route: CrossJurisdictionSwapRoute;
  admittedAt?: number;
  resolvingAt?: number;
  closedAt?: number;
  closeReason?: string;
  updatedAt: number;
}

export interface CrossJurisdictionSwapRoute {
  orderId: string;
  routeHash?: string;
  bookOwnerEntityId?: string;
  venueId?: string;
  sourceSignerId?: string;
  sourceHubSignerId?: string;
  targetHubSignerId?: string;
  targetSignerId?: string;
  bookHubSignerId?: string;
  makerEntityId: string;
  hubEntityId: string;
  source: CrossJurisdictionSwapLeg;
  target: CrossJurisdictionSwapLeg;
  /** Signed Account-clock snapshots; both are committed by routeHash. */
  sourceDisputeConfig: CrossJurisdictionDisputeConfig;
  targetDisputeConfig: CrossJurisdictionDisputeConfig;
  sourcePull?: CrossJurisdictionPullLeg;
  targetPull?: CrossJurisdictionPullLeg;
  sourceCloseProof?: CrossJurisdictionCloseProof;
  targetCloseProof?: CrossJurisdictionCloseProof;
  priceTicks?: bigint;
  fillSeq?: number;
  cumulativeFillRatio?: number; // Coarse 0-65535 ratio; this is the on-chain uint16 dispute form.
  fillNumerator?: bigint;
  fillDenominator?: bigint;
  filledSourceAmount?: bigint;
  filledTargetAmount?: bigint;
  /** Cumulative book execution amounts; cooperative close uses source spend. */
  executionSourceAmount?: bigint;
  executionTargetAmount?: bigint;
  pendingClearRequestedAt?: number;
  domain?: CrossJurisdictionRouteDomain;
  timePolicy?: CrossJurisdictionTimePolicy;
  clearingPolicy?: 'manual' | 'full_fill' | 'cancel_and_clear';
  riskMode?: 'fully_collateralized' | 'partially_collateralized' | 'credit_line' | 'unsecured_internalized';
  claimedRatio?: number;
  /** Highest ratio in each leg's registry slot, whoever wrote it. The registry refuses late writes, so it always counts. */
  sourceRegistryFillRatio?: number;
  targetRegistryFillRatio?: number;
  /** The one witness the Source Hub discloses on chain: two ratios of one ladder combine into a larger one. */
  sourceReveal?: CrossJurisdictionRevealWitness;
  /** The highest witness the Target user sent or scheduled. The WAL outbox owns its publication and retries. */
  targetReveal?: CrossJurisdictionRevealWitness;
  sourceClaimed?: bigint;
  targetClaimed?: bigint;
  status: CrossJurisdictionSwapStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  settledAt?: number;
  error?: string;
  memo?: string;
}
