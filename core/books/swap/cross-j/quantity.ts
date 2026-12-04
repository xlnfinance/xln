import { getTokenInfo } from '../../../account/utils';
import {
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapLotScaleForDecimals,
  ORDERBOOK_PRICE_SCALE,
} from '../types';

/**
 * Canonical executable cross-j book quantity for confirmed base-asset decimals.
 *
 * A book lot expands back to `lotScale` base units. Rounding a remainder up
 * would advertise more than the signed route owns; a later match either
 * overfills the Pull or produces a cache mismatch. Floor is therefore the
 * only conservative representation. A sub-lot remainder is closed through
 * the route's explicit dust/cancel policy, never by minting one extra lot.
 */
const crossJurisdictionBookQtyLotsForDecimals = (
  baseDecimals: number,
  baseAmount: bigint,
): bigint => {
  if (baseAmount <= 0n) return 0n;
  return baseAmount / getSwapLotScaleForDecimals(baseDecimals);
};

export const crossJurisdictionBookQtyLots = (
  baseTokenId: number,
  baseAmount: bigint,
): bigint => crossJurisdictionBookQtyLotsForDecimals(getTokenInfo(baseTokenId).decimals, baseAmount);

/**
 * Cap a resting route by both signed legs at its committed limit price using
 * each leg's confirmed jurisdiction decimals (e.g. TRON WTRX=6 vs EVM WETH=18
 * both occupying token slot 2 on their respective chains).
 */
export const crossJurisdictionExecutableQtyLotsForDimensions = (
  baseDecimals: number,
  quoteDecimals: number,
  baseAmount: bigint,
  quoteAmount: bigint,
  priceTicks: bigint,
): bigint => {
  const lotScale = getSwapLotScaleForDecimals(baseDecimals);
  const numerator = lotScale * priceTicks * 10n ** BigInt(quoteDecimals);
  if (numerator <= 0n || quoteAmount <= 0n) return 0n;
  const denominator = ORDERBOOK_PRICE_SCALE * 10n ** BigInt(baseDecimals);
  const quoteBound = ((quoteAmount + 1n) * denominator - 1n) / numerator;
  const lots = crossJurisdictionBookQtyLotsForDecimals(baseDecimals, baseAmount);
  const bounded = lots < quoteBound ? lots : quoteBound;
  const exact = getSwapExactQuoteLotMultipleAtPriceForDimensions(baseDecimals, quoteDecimals, priceTicks);
  return bounded - bounded % exact;
};

/** Cap a resting route by both signed legs using the default token catalog. */
export const crossJurisdictionExecutableQtyLots = (
  baseTokenId: number,
  quoteTokenId: number,
  baseAmount: bigint,
  quoteAmount: bigint,
  priceTicks: bigint,
): bigint => crossJurisdictionExecutableQtyLotsForDimensions(
  getTokenInfo(baseTokenId).decimals,
  getTokenInfo(quoteTokenId).decimals,
  baseAmount,
  quoteAmount,
  priceTicks,
);
