/**
 * Deterministic routing fee helpers.
 *
 * Directional pricing:
 * utilization = 1 - (outCapacity / totalCapacity)
 * effectivePPM = basePPM * (1 + utilization)
 */
const PPM_DENOM = 1_000_000n;
export const MAX_ROUTING_FEE_PPM = 999_999;
const DIRECTIONAL_UTIL_STEP_PPM = 50_000n; // 5% utilization buckets
const DIRECTIONAL_UTIL_CAP_PPM = 500_000n; // cap uplift at +50% (1.5x base fee)

const clampNonNegative = (value: bigint): bigint => (value < 0n ? 0n : value);

export const sanitizeFeePPM = (raw: unknown, defaultValue: number = 1): number => {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return defaultValue;
    n = Number(trimmed);
  } else {
    return defaultValue;
  }
  if (!Number.isFinite(n)) return defaultValue;
  const v = Math.floor(n);
  if (v < 0) return 0;
  if (v > MAX_ROUTING_FEE_PPM) return MAX_ROUTING_FEE_PPM;
  return v;
};

export const sanitizeBaseFee = (raw: bigint): bigint => clampNonNegative(raw);

/**
 * Effective directional PPM derived from account direction utilization.
 * - outCapacity: available amount in this direction
 * - inCapacity: reverse-side capacity (used to estimate total directional room)
 */
export const calculateDirectionalFeePPM = (
  basePPM: number,
  outCapacity: bigint,
  inCapacity: bigint
): number => {
  const base = sanitizeFeePPM(basePPM, 1);
  const out = clampNonNegative(outCapacity);
  const inn = clampNonNegative(inCapacity);
  const total = out + inn;
  if (total <= 0n) return base;

  // utilScaled in [0, 1_000_000]
  let utilScaled = ((total - out) * PPM_DENOM) / total;
  if (utilScaled > DIRECTIONAL_UTIL_CAP_PPM) utilScaled = DIRECTIONAL_UTIL_CAP_PPM;
  // Quantize to reduce jitter from tiny balance/capacity changes
  utilScaled = (utilScaled / DIRECTIONAL_UTIL_STEP_PPM) * DIRECTIONAL_UTIL_STEP_PPM;
  const effective = BigInt(base) + (BigInt(base) * utilScaled) / PPM_DENOM;
  const asNumber = Number(effective);
  return Number.isFinite(asNumber)
    ? Math.min(MAX_ROUTING_FEE_PPM, Math.max(0, Math.floor(asNumber)))
    : base;
};

export const calculateHopFee = (amountIn: bigint, feePPM: number, baseFee: bigint): bigint => {
  const amt = clampNonNegative(amountIn);
  const ppm = BigInt(sanitizeFeePPM(feePPM, 1));
  const base = sanitizeBaseFee(baseFee);
  return base + (amt * ppm) / PPM_DENOM;
};
