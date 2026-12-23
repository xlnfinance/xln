// Only statuses with a live production writer belong here. The pre-book lock
// states and the per-leg claimed states were vestigial: every real terminal
// transition is driven by the Hub-authored atomic Account close or by dispute
// finality, never by a per-leg claim flag. An order that nobody filled ends as `cancelled`, whatever closed it: there is
// no expiry (see extensions/cross-j/deadlines.ts).
export type CrossJurisdictionSwapStatus =
  | 'intent'
  | 'target_prepared'
  | 'resting'
  | 'partially_filled'
  | 'clear_requested'
  | 'clearing'
  | 'settled'
  | 'cancelled';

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

type CrossJurisdictionBookLeg = 'source' | 'target';

export type CrossJurisdictionBookStatus =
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
  updatedAt: number;
}

/**
 * One cross-chain order. Its user signs the id, the two legs, the four signers and the creation time; the route hash
 * covers exactly these. The rest follows from them (both deadlines, the market, the Hub Entity that keeps the book) or
 * is progress.
 */
export interface CrossJurisdictionSwapRoute {
  orderId: string;
  routeHash?: string;
  sourceSignerId?: string;
  sourceHubSignerId?: string;
  targetHubSignerId?: string;
  targetSignerId?: string;
  source: CrossJurisdictionSwapLeg;
  target: CrossJurisdictionSwapLeg;
  sourcePull?: CrossJurisdictionPullLeg;
  targetPull?: CrossJurisdictionPullLeg;
  /** One close, one proof for both legs. A Hub keeps it from its proposal on, a user from the commit. */
  closeProof?: CrossJurisdictionCloseProof;
  fillSeq?: number;
  /** The whole fill: both legs settle floor(total * ratio / 65535), off-chain and in a dispute. */
  cumulativeFillRatio?: number;
  /** Cumulative book execution amounts; cooperative close uses source spend. */
  executionSourceAmount?: bigint;
  executionTargetAmount?: bigint;
  /** Highest ratio in each leg's registry slot, whoever wrote it. The registry refuses late writes, so it always counts. */
  sourceRegistryFillRatio?: number;
  targetRegistryFillRatio?: number;
  /** The one witness the Source Hub discloses on chain: two ratios of one ladder combine into a larger one. */
  sourceReveal?: CrossJurisdictionRevealWitness;
  status: CrossJurisdictionSwapStatus;
  /** Milliseconds. The order trades for two days from here (`crossJDeadlines`). */
  createdAt: number;
  updatedAt: number;
}
