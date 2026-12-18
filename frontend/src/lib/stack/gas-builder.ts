/**
 * Pure arithmetic of the gas builder: input validation, contract limits and fees.
 * The gas formula itself is the generator's `predictGas`; it is not repeated here.
 */
import { predictGas, type GasModelFit, type OneTimeGroup } from '../../../../jurisdictions/scripts/stack-interface/fit';

export type CountInput = { key: string; label: string; min: number; flag?: boolean };
export type Constraint = { limit: string; of: readonly string[]; per?: string };
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const WEI_PER_NATIVE = 10n ** 18n;
const USD_MICROS = 10n ** 6n;

/** A whole number in [min, max]; an empty field counts as the minimum. */
export const parseCount = (text: string, input: CountInput): Parsed<number> => {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: true, value: input.min };
  if (!/^\d{1,6}$/.test(trimmed)) return { ok: false, error: `${input.label}: enter a whole number` };
  const value = Number(trimmed);
  if (value < input.min) return { ok: false, error: `${input.label}: at least ${input.min}` };
  if (input.flag && value > 1) return { ok: false, error: `${input.label}: 0 or 1` };
  return { ok: true, value };
};

/** A non-negative decimal with at most `decimals` fraction digits, scaled to an integer. */
export const parseDecimal = (text: string, decimals: number, label: string): Parsed<bigint | null> => {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: true, value: null };
  const match = /^(\d{1,12})(?:\.(\d*))?$/.exec(trimmed);
  if (!match) return { ok: false, error: `${label}: enter a number such as 0.5` };
  const [, whole = '0', fraction = ''] = match;
  if (fraction.length > decimals) return { ok: false, error: `${label}: at most ${decimals} decimal places` };
  return { ok: true, value: BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0') };
};

const sum = (counts: Record<string, number>, keys: readonly string[]): number =>
  keys.reduce((total, key) => total + (counts[key] ?? 0), 0);

/** Every contract limit the chosen counts break, as a sentence naming the Solidity constant. */
export const limitViolations = (
  counts: Record<string, number>,
  constraints: readonly Constraint[],
  limits: Record<string, number>,
  labelOf: (key: string) => string,
): string[] =>
  constraints.flatMap(constraint => {
    const limit = limits[constraint.limit];
    if (limit === undefined) throw new Error(`GAS_BUILDER_LIMIT_UNKNOWN:${constraint.limit}`);
    const parents = constraint.per === undefined ? 1 : counts[constraint.per] ?? 0;
    const used = sum(counts, constraint.of);
    if (used <= limit * parents) return [];
    // A limit over many kinds of operation is named by its count; listing every label hides the number.
    const what = constraint.of.length > 2 ? `${constraint.of.length} kinds of operation together` : constraint.of.map(labelOf).join(' + ');
    return [
      constraint.per === undefined
        ? `${what}: ${used} exceeds ${constraint.limit} = ${limit}`
        : `${what}: ${used} exceeds ${constraint.limit} = ${limit} per ${labelOf(constraint.per)} (${parents})`,
    ];
  });

/** Parameters set beyond the largest measured count: the prediction there is an extrapolation. */
export const extrapolated = (counts: Record<string, number>, fit: GasModelFit): string[] =>
  Object.entries(counts).filter(([key, count]) => count > (fit.measuredRange[key]?.max ?? 0)).map(([key]) => key);

export const batchGas = (counts: Record<string, number>, fit: GasModelFit, groups: readonly OneTimeGroup[]): number =>
  predictGas(fit, groups, counts);

/** Share of a cap in hundredths of a percent, rounded up so 100.00% never hides an overrun. */
export const capShareBps = (gas: number, cap: number): number => Math.ceil((gas * 10_000) / cap);

export const formatBps = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

const formatScaled = (value: bigint, scale: bigint, maxDecimals: number): string => {
  const whole = value / scale;
  const digits = (scale.toString().length - 1);
  const fraction = (value % scale).toString().padStart(digits, '0').slice(0, maxDecimals).replace(/0+$/, '');
  return `${whole.toLocaleString('en-US')}${fraction ? `.${fraction}` : ''}`;
};

export type Fee = { native: string; usd: string | null };

/**
 * @param gasPriceWei gas price in wei (gwei input scaled by 1e9)
 * @param nativeUsdMicros price of one native token in millionths of a dollar, or null
 */
export const feeOf = (gas: number, gasPriceWei: bigint, nativeUsdMicros: bigint | null): Fee => {
  const feeWei = BigInt(gas) * gasPriceWei;
  const usdMicros = nativeUsdMicros === null ? null : (feeWei * nativeUsdMicros) / WEI_PER_NATIVE;
  return {
    native: formatScaled(feeWei, WEI_PER_NATIVE, 9),
    usd: usdMicros === null ? null : `$${formatScaled(usdMicros, USD_MICROS, usdMicros < USD_MICROS ? 6 : 2)}`,
  };
};

/** A gwei amount parsed with this many decimals is already a whole number of wei. */
export const GWEI_DECIMALS = 9;
/** A dollar price parsed with this many decimals is in millionths of a dollar. */
export const USD_DECIMALS = 6;
