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

/** Why an order did not open. `refused` is what a Hub keeps when the wallet said no; the wallet keeps the reason. */
export type CrossJurisdictionOpeningRefusal =
  | 'no-permission'
  | 'too-late'
  | 'alone'
  | 'invalid'
  | 'no-money'
  | 'above-limit'
  | 'refused';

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

/** Opening-time binding of a pull to its route; fill progress never reaches it. */
export interface CrossJurisdictionPullBinding {
  orderId: string;
  routeHash: string;
  leg: CrossJurisdictionBookLeg;
}

/**
 * One cross-chain order. Its user signs the id, the two legs, the four signers and the creation time; the route hash
 * covers exactly these. The rest follows from them (the market, the Hub Entity that keeps the book) or is progress.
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
  fillSeq?: number;
  /** The whole fill: both legs settle floor(total * ratio / 65535), off-chain and in a dispute. */
  cumulativeFillRatio?: number;
  /** Cumulative book execution amounts; cooperative close uses source spend. */
  executionSourceAmount?: bigint;
  executionTargetAmount?: bigint;
  /** What each leg's registry slot pays, whoever wrote it. Zero on Source after a late raise, as in ClauseEvaluator. */
  sourceRegistryFillRatio?: number;
  targetRegistryFillRatio?: number;
  /** The one witness the Source Hub discloses on chain: two ratios of one ladder combine into a larger one. */
  sourceReveal?: CrossJurisdictionRevealWitness;
  status: CrossJurisdictionSwapStatus;
  /** Only beside status `cancelled`: the order never opened in this Entity, and why. The first reason stays. */
  openingRefusal?: CrossJurisdictionOpeningRefusal;
  /** Milliseconds. The order may open for one day from here (`crossJOpeningEnd`), and then rests without a term. */
  createdAt: number;
  updatedAt: number;
}
