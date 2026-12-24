import { getDefaultRebalanceBaseFeeForToken } from '@xln/core/account/config/defaults';
import type { RebalanceFeePolicy } from '@xln/core/account/tx/handlers/rebalance/request-collateral';
import type { TokenDecimals } from '@xln/core/account/tx/units';
import type { TokenId } from '@xln/core/protocol/units';
import { wholeUsdToTokenAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import type { SavedCollateralPolicy } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { amountInputText, formatMoney } from '../format';
import { hasDollarRate } from './prices';

/** What the person chose once, in dollars, for every currency. */
export type CollateralLimitsUsd = Pick<SavedCollateralPolicy, 'softLimitUsd' | 'hardLimitUsd' | 'maxFeeUsd'>;

/**
 * Input text, in token units, for the dollar policy saved on this device.
 * Invariant: a dollar figure never reaches the signed token limits unconverted.
 * A token without a committed dollar rate starts empty and the person types it.
 */
export function collateralPolicyInputs(
  policy: CollateralLimitsUsd,
  tokenId: TokenId,
  decimals: TokenDecimals,
): { soft: string; hard: string; fee: string } {
  const text = (usd: number): string =>
    hasDollarRate(tokenId) ? amountInputText(wholeUsdToTokenAmount(tokenId, BigInt(usd)), decimals) : '';
  return { soft: text(policy.softLimitUsd), hard: text(policy.hardLimitUsd), fee: text(policy.maxFeeUsd) };
}

/** The same dollar policy in the units that the opening signs. */
export const collateralPolicyAmounts = (
  policy: CollateralLimitsUsd,
  tokenId: TokenId,
) => ({
  r2cRequestSoftLimit: wholeUsdToTokenAmount(tokenId, BigInt(policy.softLimitUsd)),
  hardLimit: wholeUsdToTokenAmount(tokenId, BigInt(policy.hardLimitUsd)),
  maxAcceptableFee: wholeUsdToTokenAmount(tokenId, BigInt(policy.maxFeeUsd)),
});

type HubFee = Pick<RebalanceFeePolicy, 'baseFee' | 'gasFee' | 'liquidityFeeBps'>;
type AutomaticLimits = { softLimit: bigint; maxFee: bigint; maxFeeBps: number };

/** What a hub takes for collateral, before an Account with it exists. The exact terms are signed into the Account. */
export const expectedHubFee = (tokenId: TokenId, publishedShareBps = '1'): HubFee => ({
  baseFee: getDefaultRebalanceBaseFeeForToken(tokenId),
  gasFee: 0n,
  liquidityFeeBps: BigInt(publishedShareBps),
});

/**
 * The debts of a hub for which its fee fits the limits of the person, by the rule of `checkAutoRebalance`.
 * For any other debt the wallet asks for nothing and nobody hears of it, so a form shows the range before
 * the person signs. Null: the fee never fits.
 */
export function automaticCollateralRange(fee: HubFee, limits: AutomaticLimits): { from: bigint; to: bigint | null } | null {
  const fixed = fee.baseFee + fee.gasFee;
  const margin = BigInt(limits.maxFeeBps) - fee.liquidityFeeBps;
  if (margin <= 0n || fixed > limits.maxFee) return null;
  const affordable = (fixed * 10_000n) / margin + 1n;
  const from = affordable > limits.softLimit ? affordable : limits.softLimit;
  const to = fee.liquidityFeeBps === 0n ? null : ((limits.maxFee - fixed + 1n) * 10_000n - 1n) / fee.liquidityFeeBps;
  return to !== null && to < from ? null : { from, to };
}

/** The range as one or two sentences for a form that opens an Account. */
export function automaticCollateralNote(fee: HubFee, limits: AutomaticLimits, show: (amount: bigint) => string): string {
  const range = automaticCollateralRange(fee, limits);
  if (!range) return 'With these limits your wallet never asks by itself, because the fee of the hub is always above them.';
  const from = show(range.from);
  const debts = range.to === null ? `at least ${from}` : `between ${from} and ${show(range.to)}`;
  const reason = range.from > limits.softLimit ? ` For less than ${from} the fee of the hub is above ${limits.maxFeeBps / 100}% of it.` : '';
  return `With these limits your wallet asks by itself while a hub owes you ${debts} in one asset.${reason}`;
}

export type AutomaticAsset = { symbol: string; decimals: TokenDecimals; fee: HubFee; softLimit: bigint; maxFee: bigint };

/** Between which debts the wallet asks in an open Account, for every asset with automatic collateral. */
export function automaticCollateralStarts(assets: readonly AutomaticAsset[], maxFeeBps: number): string {
  const starts: string[] = [];
  const never: string[] = [];
  for (const { symbol, decimals, fee, softLimit, maxFee } of assets) {
    const range = automaticCollateralRange(fee, { softLimit, maxFee, maxFeeBps });
    const upTo = range?.to ? ` (up to ${formatMoney(range.to, decimals)} ${symbol})` : '';
    if (range) starts.push(`${formatMoney(range.from, decimals)} ${symbol}${upTo}`);
    else never.push(symbol);
  }
  const asks = starts.length > 0 ? `Your wallet asks for collateral by itself once they owe you ${starts.join(', ')}.` : '';
  const silent = never.length > 0 ? `It never asks for ${never.join(', ')}, because their fee is always above this limit.` : '';
  return `${asks} ${silent}`.trim();
}
