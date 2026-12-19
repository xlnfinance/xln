export const USD_CREDIT_MINOR_DECIMALS = 6 as const;
export const USD_CREDIT_MINOR_SCALE = 1_000_000n;
export const DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR = 50_000_000_000n;
export const DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS = 300_000 as const;
export const DEFAULT_MAX_REBALANCE_FEE_BPS = 50 as const;
export const MAX_REBALANCE_FEE_BPS_LIMIT = 10_000 as const;

export type ObservedMarketQuoteOrder = Readonly<{
  orderId: string;
  ownerId: string;
  priceTicks: bigint;
  qtyLots: bigint;
  placedAt: number;
}>;

export type ObservedMarketQuoteBook = Readonly<{
  pairId: string;
  baseTokenDecimals: number;
  quoteTokenDecimals: number;
  bids: readonly ObservedMarketQuoteOrder[];
  asks: readonly ObservedMarketQuoteOrder[];
}>;

/** Storage-safe JSON/msgpack representation of one resting order in an observed quote book. */
export type ObservedMarketQuoteOrderRecord = Readonly<{
  orderId: string;
  ownerId: string;
  priceTicks: string;
  qtyLots: string;
  placedAt: number;
}>;

/** Storage-safe JSON/msgpack representation of an observed non-debtor quote book snapshot. */
export type ObservedMarketQuoteBookRecord = Readonly<{
  pairId: string;
  baseTokenDecimals: number;
  quoteTokenDecimals: number;
  bids: readonly ObservedMarketQuoteOrderRecord[];
  asks: readonly ObservedMarketQuoteOrderRecord[];
}>;

export type AccountCreditorPolicy = Readonly<{
  usdCreditLimitMinor: bigint | null;
  tokenHardLimits?: Readonly<Record<number, bigint>>;
  maxQuoteAgeMs?: number;
  maxRebalanceFeeBps?: number;
}>;

/** Storage-safe JSON/msgpack representation of a local creditor policy. */
export type AccountCreditorPolicyRecord = Readonly<{
  usdCreditLimitMinor: string | null;
  tokenHardLimits?: Readonly<Record<string, string>>;
  maxQuoteAgeMs?: number;
  maxRebalanceFeeBps?: number;
  updatedAt: number;
}>;

export type AccountCreditorPolicyStatus =
  | 'unconfigured'
  | 'ok'
  | 'over_usd_limit'
  | 'over_token_hard_limit'
  | 'stale_quote'
  | 'missing_quote'
  | 'insufficient_quote_depth';

export type AccountCreditorQuoteStatus =
  | 'usd_anchor'
  | 'quoted'
  | 'missing_quote'
  | 'stale_quote'
  | 'insufficient_quote_depth'
  | 'unexposed';

export type AccountCreditorTokenUsage = Readonly<{
  tokenId: number;
  debtMinor: bigint;
  peerCreditLimitMinor: bigint;
  hardLimitMinor: bigint | null;
  usdMinor: bigint | null;
  quoteStatus: AccountCreditorQuoteStatus;
  quoteUpdatedAt: number | null;
  additionalCreditMinor?: bigint;
  availableReceiveMinor?: bigint;
}>;

export type AccountCreditorEvaluation = Readonly<{
  entityId: string;
  counterpartyId: string;
  evaluatedAt: number;
  status: AccountCreditorPolicyStatus;
  reduceOnly: boolean;
  usdCreditLimitMinor: bigint | null;
  usdUsedMinor: bigint | null;
  usdRemainingMinor: bigint | null;
  maxQuoteAgeMs: number | null;
  maxRebalanceFeeBps: number;
  tokens: AccountCreditorTokenUsage[];
}>;

export type AccountCreditorTokenValuation = Readonly<{
  usdMinor: bigint | null;
  status: AccountCreditorQuoteStatus;
  quoteUpdatedAt: number | null;
}>;
