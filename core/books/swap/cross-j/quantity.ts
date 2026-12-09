import { getTokenInfo } from '../../../account/utils';
import {
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapLotScaleForDecimals,
  ORDERBOOK_PRICE_SCALE,
} from '../types';

const safeDescribe = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  try {
    return String(value).slice(0, 64);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

const requireValidDecimals = (value: number, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 255) {
    throw new Error(`CROSS_J_SWAP_${label}_INVALID:${safeDescribe(value)}`);
  }
  return value;
};

const requireBigInt = (value: bigint, label: string): bigint => {
  if (typeof value !== 'bigint') {
    throw new Error(`CROSS_J_SWAP_${label}_INVALID:${safeDescribe(value)}`);
  }
  return value;
};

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
  const validBaseDecimals = requireValidDecimals(baseDecimals, 'BASE_DECIMALS');
  const validBaseAmount = requireBigInt(baseAmount, 'BASE_AMOUNT');
  if (validBaseAmount <= 0n) return 0n;
  return validBaseAmount / getSwapLotScaleForDecimals(validBaseDecimals);
};

export const crossJurisdictionBookQtyLots = (
  baseTokenId: number,
  baseAmount: bigint,
): bigint => {
  const validBaseAmount = requireBigInt(baseAmount, 'BASE_AMOUNT');
  return crossJurisdictionBookQtyLotsForDecimals(getTokenInfo(baseTokenId).decimals, validBaseAmount);
};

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
  const validBaseDecimals = requireValidDecimals(baseDecimals, 'BASE_DECIMALS');
  const validQuoteDecimals = requireValidDecimals(quoteDecimals, 'QUOTE_DECIMALS');
  const validBaseAmount = requireBigInt(baseAmount, 'BASE_AMOUNT');
  const validQuoteAmount = requireBigInt(quoteAmount, 'QUOTE_AMOUNT');
  const validPriceTicks = requireBigInt(priceTicks, 'PRICE_TICKS');
  if (validBaseAmount <= 0n || validQuoteAmount <= 0n || validPriceTicks <= 0n) return 0n;
  const lotScale = getSwapLotScaleForDecimals(validBaseDecimals);
  const numerator = lotScale * validPriceTicks * 10n ** BigInt(validQuoteDecimals);
  if (numerator <= 0n) return 0n;
  const denominator = ORDERBOOK_PRICE_SCALE * 10n ** BigInt(validBaseDecimals);
  const quoteBound = ((validQuoteAmount + 1n) * denominator - 1n) / numerator;
  const lots = crossJurisdictionBookQtyLotsForDecimals(validBaseDecimals, validBaseAmount);
  const bounded = lots < quoteBound ? lots : quoteBound;
  const exact = getSwapExactQuoteLotMultipleAtPriceForDimensions(validBaseDecimals, validQuoteDecimals, validPriceTicks);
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
