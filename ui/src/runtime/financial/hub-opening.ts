import { DEFAULT_ACCOUNT_TOKEN_IDS } from '@xln/core/account/config/defaults';
import type { AccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import { DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR, DEFAULT_MAX_REBALANCE_FEE_BPS } from '@xln/core/account/credit-policy/types';
import type { EntityTx } from '@xln/core/node/api/public/runtime-module';
import { asTokenId, type TokenId } from '@xln/core/protocol/units';
import { getHubOpeningCredit } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { collateralPolicyAmounts, type CollateralLimitsUsd } from './collateral-policy';

// One decision drives both the checkbox and the opening batch. Formatting
// differences such as trailing zeros must never change the assets granted.
export function openingAssetScope(amount: bigint | null, hubCredit: bigint, selected: boolean) {
  const eligible = hubCredit > 0n && amount === hubCredit;
  return { eligible, useDefaults: eligible && selected };
}

export type VerifiedHubOpeningParams = Readonly<{
  hubEntityId: string;
  primaryTokenId: TokenId;
  primaryCreditAmount: bigint;
  extendMultiAssetDefaults: boolean;
  disputeConfig: AccountDisputeConfig;
  rebalancePolicy?: {
    r2cRequestSoftLimit: bigint;
    hardLimit: bigint;
    maxAcceptableFee: bigint;
  } | null;
  /** `openAccount` signs limits for the primary asset only; every other default asset takes these. */
  otherAssetLimits: CollateralLimitsUsd | null;
  usdCreditLimitMinor?: bigint | null;
  maxRebalanceFeeBps?: number;
}>;

/**
 * Compute the USD credit policy ceiling for a verified Hub opening.
 * Default openings use the operator-approved `$50,000` ceiling. Explicit custom
 * amounts ceil-divide to the nearest micro-USD (so `1 wei` WETH becomes `1n`,
 * never `$50,000`), and unpriced custom tokens pass `null` (protocol cap only).
 */
export function resolveOpeningUsdCreditLimitMinor(params: Readonly<{
  useDefaults: boolean;
  creditAmount: bigint;
  decimals: number;
  usdMicrosPerUnit: bigint | null;
}>): bigint | null {
  if (params.useDefaults) return DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR;
  if (params.usdMicrosPerUnit === null || params.usdMicrosPerUnit <= 0n || params.creditAmount < 0n) {
    return null;
  }
  const scale = 10n ** BigInt(params.decimals);
  return (params.creditAmount * params.usdMicrosPerUnit + scale - 1n) / scale;
}

/**
 * Atomic onboarding batch for a user-selected or operator Hub.
 * Grants the opening credit on every default asset (including WETH). Automatic
 * collateral is on by default: once the hub owes more than the soft limit, the
 * wallet asks it to lock collateral, for a fee below the cap. Without that the
 * whole balance stays an unsecured claim on the hub. Zero turns it off.
 */
export function buildVerifiedHubOpeningTxs(params: VerifiedHubOpeningParams): EntityTx[] {
  const hubEntityId = params.hubEntityId.trim().toLowerCase();
  const usdCreditLimitMinor = params.usdCreditLimitMinor === undefined
    ? DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR
    : params.usdCreditLimitMinor;
  const maxRebalanceFeeBps = params.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS;
  const txs: EntityTx[] = [
    {
      type: 'openAccount',
      data: {
        targetEntityId: hubEntityId,
        creditAmount: params.primaryCreditAmount,
        ...(params.rebalancePolicy && maxRebalanceFeeBps > 0 ? { rebalancePolicy: params.rebalancePolicy } : {}),
        tokenId: params.primaryTokenId,
        disputeConfig: params.disputeConfig,
      },
    },
  ];
  if (params.extendMultiAssetDefaults) {
    for (const tokenId of DEFAULT_ACCOUNT_TOKEN_IDS) {
      if (tokenId === params.primaryTokenId) continue;
      txs.push({
        type: 'extendCredit',
        data: {
          counterpartyEntityId: hubEntityId,
          tokenId,
          amount: getHubOpeningCredit(asTokenId(tokenId)),
        },
      });
    }
  }
  txs.push({
    type: 'setAccountCreditPolicy',
    data: {
      counterpartyEntityId: hubEntityId,
      usdCreditLimitMinor,
      maxRebalanceFeeBps,
    },
  });
  if (params.extendMultiAssetDefaults && params.otherAssetLimits && maxRebalanceFeeBps > 0) {
    for (const tokenId of DEFAULT_ACCOUNT_TOKEN_IDS) {
      if (tokenId === params.primaryTokenId) continue;
      const limits = collateralPolicyAmounts(params.otherAssetLimits, asTokenId(tokenId));
      txs.push({ type: 'setRebalancePolicy', data: { counterpartyEntityId: hubEntityId, tokenId, ...limits } });
    }
  }
  return txs;
}
