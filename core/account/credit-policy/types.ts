import type { JurisdictionConfig } from '../../protocol/config/jurisdiction-config';

export const USD_CREDIT_MINOR_DECIMALS = 6 as const;
export const DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR = 50_000_000_000n;
export const DEFAULT_MAX_REBALANCE_FEE_BPS = 50 as const;
export const MAX_REBALANCE_FEE_BPS_LIMIT = 10_000 as const;

export type AccountCreditorPolicy = Readonly<{
  usdCreditLimitMinor: bigint | null;
  tokenHardLimits?: Readonly<Record<number, bigint>>;
  maxRebalanceFeeBps?: number;
}>;

/** Storage-safe JSON/msgpack representation of a local creditor policy. */
export type AccountCreditorPolicyRecord = Readonly<{
  usdCreditLimitMinor: string | null;
  tokenHardLimits?: Readonly<Record<string, string>>;
  maxRebalanceFeeBps?: number;
  updatedAt: number;
}>;

/** What the policy needs from an Entity. Workers receive only this. */
export type CreditState = {
  entityId: string;
  config: { jurisdiction?: Pick<JurisdictionConfig, 'usdReferenceTokens'> };
  accountCreditPolicies?: Readonly<Record<string, AccountCreditorPolicyRecord>>;
};

export type AccountCreditorPolicyStatus =
  | 'unconfigured'
  | 'ok'
  | 'over_usd_limit'
  | 'over_token_hard_limit';

export type AccountCreditorTokenUsage = Readonly<{
  tokenId: number;
  debtMinor: bigint;
  peerCreditLimitMinor: bigint;
  hardLimitMinor: bigint | null;
  /** Null: the token has no committed rate and is not part of the dollar limit. */
  usdMinor: bigint | null;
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
  usdUsedMinor: bigint;
  usdRemainingMinor: bigint | null;
  maxRebalanceFeeBps: number;
  policyFingerprint: string;
  tokens: AccountCreditorTokenUsage[];
}>;
