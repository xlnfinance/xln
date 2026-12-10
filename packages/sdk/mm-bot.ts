/**
 * Deterministic external Market Maker quoting helper for XLN orderbooks.
 * Uses exact BigInt fixed-point integer arithmetic (1e8 price ticks, bps spread)
 * so external bots never introduce float rounding drift against hub books.
 */

export const PRICE_TICK_SCALE = 100_000_000n;
const BPS_DENOMINATOR = 10_000n;

export type MmQuotePolicy = Readonly<{
  /** Mid-market reference price in 1e8 integer ticks (e.g., 1.00000000 = 100_000_000n). */
  midPriceTicks: bigint;
  /** Half-spread in basis points (1..5_000). */
  halfSpreadBps: bigint;
  /** Maximum skew adjustment in basis points when inventory reaches target band edge. */
  maxSkewBps: bigint;
  /** Current base-asset inventory in minor units (can be negative for net short). */
  inventoryMinor: bigint;
  /** Soft inventory limit in minor units (positive). Quotes skew against excess inventory. */
  maxInventoryMinor: bigint;
  /** Standard quote size in base-asset minor units (positive). */
  quoteSizeMinor: bigint;
}>;

export type MmTwoSidedQuote = Readonly<{
  bidPriceTicks: bigint;
  askPriceTicks: bigint;
  bidSizeMinor: bigint;
  askSizeMinor: bigint;
  skewBps: bigint;
}>;

const formatInvalid = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
};

const assertPositive = (value: bigint, code: string): void => {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new Error(`${code}:${formatInvalid(value)}`);
  }
};

const clampBigInt = (value: bigint, min: bigint, max: bigint): bigint =>
  value < min ? min : value > max ? max : value;

/**
 * Compute deterministic two-sided bid/ask quotes with linear inventory skew and
 * hard one-sided pause when inventory exceeds `maxInventoryMinor`.
 */
export const computeTwoSidedQuote = (policy: MmQuotePolicy): MmTwoSidedQuote => {
  if (!policy || typeof policy !== 'object') {
    throw new Error('XLN_MM_POLICY_INVALID');
  }
  assertPositive(policy.midPriceTicks, 'XLN_MM_MID_PRICE_INVALID');
  assertPositive(policy.maxInventoryMinor, 'XLN_MM_MAX_INVENTORY_INVALID');
  assertPositive(policy.quoteSizeMinor, 'XLN_MM_QUOTE_SIZE_INVALID');
  if (typeof policy.halfSpreadBps !== 'bigint' || policy.halfSpreadBps < 1n || policy.halfSpreadBps > 5_000n) {
    throw new Error(`XLN_MM_HALF_SPREAD_INVALID:${formatInvalid(policy.halfSpreadBps)}`);
  }
  if (typeof policy.maxSkewBps !== 'bigint' || policy.maxSkewBps < 0n || policy.maxSkewBps > 5_000n) {
    throw new Error(`XLN_MM_MAX_SKEW_INVALID:${formatInvalid(policy.maxSkewBps)}`);
  }
  if (typeof policy.inventoryMinor !== 'bigint') {
    throw new Error(`XLN_MM_INVENTORY_INVALID:${formatInvalid(policy.inventoryMinor)}`);
  }

  const rawSkew = (policy.inventoryMinor * policy.maxSkewBps) / policy.maxInventoryMinor;
  const skewBps = clampBigInt(rawSkew, -policy.maxSkewBps, policy.maxSkewBps);

  const bidMultiplier = BPS_DENOMINATOR - policy.halfSpreadBps - skewBps;
  const askMultiplier = BPS_DENOMINATOR + policy.halfSpreadBps - skewBps;
  if (bidMultiplier <= 0n || askMultiplier <= bidMultiplier) {
    throw new Error('XLN_MM_QUOTED_SPREAD_CROSSED');
  }

  const bidPriceTicks = (policy.midPriceTicks * bidMultiplier) / BPS_DENOMINATOR;
  const askPriceTicks = (policy.midPriceTicks * askMultiplier + (BPS_DENOMINATOR - 1n)) / BPS_DENOMINATOR;
  if (bidPriceTicks <= 0n || askPriceTicks <= bidPriceTicks) {
    throw new Error('XLN_MM_TICK_SPREAD_COLLAPSED');
  }

  const bidSizeMinor = policy.inventoryMinor >= policy.maxInventoryMinor ? 0n : policy.quoteSizeMinor;
  const askSizeMinor = policy.inventoryMinor <= -policy.maxInventoryMinor ? 0n : policy.quoteSizeMinor;

  return { bidPriceTicks, askPriceTicks, bidSizeMinor, askSizeMinor, skewBps };
};
