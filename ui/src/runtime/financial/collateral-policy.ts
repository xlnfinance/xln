import type { TokenDecimals } from '@xln/core/account/tx/units';
import type { TokenId } from '@xln/core/protocol/units';
import { hasTokenUsdRate, wholeUsdToTokenAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import type { SavedCollateralPolicy } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { amountInputText } from '../format';

/**
 * Input text, in token units, for the dollar policy saved on this device.
 * Invariant: a dollar figure never reaches the signed token limits unconverted.
 * A token without a committed dollar rate starts empty and the person types it.
 */
export function collateralPolicyInputs(
  policy: Pick<SavedCollateralPolicy, 'softLimitUsd' | 'hardLimitUsd' | 'maxFeeUsd'>,
  tokenId: TokenId,
  decimals: TokenDecimals,
): { soft: string; hard: string; fee: string } {
  const text = (usd: number): string =>
    hasTokenUsdRate(tokenId) ? amountInputText(wholeUsdToTokenAmount(tokenId, BigInt(usd)), decimals) : '';
  return { soft: text(policy.softLimitUsd), hard: text(policy.hardLimitUsd), fee: text(policy.maxFeeUsd) };
}

/** The same dollar policy in the units that the opening signs. */
export const collateralPolicyAmounts = (
  policy: Pick<SavedCollateralPolicy, 'softLimitUsd' | 'hardLimitUsd' | 'maxFeeUsd'>,
  tokenId: TokenId,
) => ({
  r2cRequestSoftLimit: wholeUsdToTokenAmount(tokenId, BigInt(policy.softLimitUsd)),
  hardLimit: wholeUsdToTokenAmount(tokenId, BigInt(policy.hardLimitUsd)),
  maxAcceptableFee: wholeUsdToTokenAmount(tokenId, BigInt(policy.maxFeeUsd)),
});
