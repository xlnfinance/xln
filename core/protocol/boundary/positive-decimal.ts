/** A positive plain decimal: `coefficient / 10^scale`. */
export type PositiveDecimal = { coefficient: bigint; scale: number };

const MAX_RAW_DECIMAL_INPUT_LENGTH = 256;
const MAX_TRIMMED_DECIMAL_LENGTH = 80;
const MAX_DECIMAL_PLACES = 255;

/** A positive plain decimal (no sign, exponent or grouping), at most 80 characters. */
export const parsePositiveDecimal = (value: unknown): PositiveDecimal | null => {
  let text: string;
  if (typeof value === 'string') {
    if (value.length > MAX_RAW_DECIMAL_INPUT_LENGTH) return null;
    text = value.trim();
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    text = String(value);
  } else {
    return null;
  }
  if (text.length === 0 || text.length > MAX_TRIMMED_DECIMAL_LENGTH) return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const fraction = match[2] ?? '';
  const coefficient = BigInt(`${match[1]}${fraction}`);
  return coefficient > 0n ? { coefficient, scale: fraction.length } : null;
};

/** Base units of a positive plain decimal, or null when invalid or exceeding `decimals` fraction digits. */
export const parsePositiveDecimalUnits = (value: unknown, decimals: number): bigint | null => {
  if (
    typeof decimals !== 'number' ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > MAX_DECIMAL_PLACES
  ) {
    return null;
  }
  const amount = parsePositiveDecimal(value);
  if (!amount || amount.scale > decimals) return null;
  return amount.coefficient * 10n ** BigInt(decimals - amount.scale);
};
