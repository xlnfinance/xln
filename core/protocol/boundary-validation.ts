import { UINT256_MAX, UINT768_MAX } from './boundary/integer-ranges';
import { isWellFormed } from './crypto/keccak-text';

export const requireBoundaryRecord = (
  value: unknown,
  code: string,
): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Map) {
    throw new Error(code);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(code);
  return value as Record<string, unknown>;
};

const MAX_LISTED_KEYS = 8;
const MAX_LISTED_KEY_CHARS = 64;

// Extra key names are attacker-sized; an unbounded list made the error text
// itself oversized wherever it was logged or recorded.
const listKeys = (keys: readonly string[]): string => {
  if (keys.length === 0) return 'none';
  const shown = keys.slice(0, MAX_LISTED_KEYS).map(key =>
    key.length > MAX_LISTED_KEY_CHARS ? `${key.slice(0, MAX_LISTED_KEY_CHARS)}...` : key);
  const hidden = keys.length - shown.length;
  return hidden > 0 ? `${shown.join(',')},+${hidden}` : shown.join(',');
};

export const requireExactBoundaryKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  code: string,
): void => {
  const allowed = new Set([...required, ...optional]);
  const missing = required.filter(key => !Object.hasOwn(value, key));
  const extra = Object.keys(value).filter(key => !allowed.has(key));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`${code}:missing=${listKeys(missing)}:extra=${listKeys(extra)}`);
  }
};

export const requireBoundaryInteger = (
  value: unknown,
  code: string,
  minimum = 0,
): number => {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new Error(`${code}:${String(value)}`);
  }
  return Number(value);
};

/**
 * Decode an external uint into the JavaScript integer representation used by
 * replica state. Converting uint256 with Number(value) first is forbidden:
 * values above 2^53 would round and could alias a different financial nonce.
 */
export const requireBoundaryUint = (
  value: unknown,
  code: string,
): number => {
  let integer: bigint;
  try {
    if (typeof value === 'bigint') {
      integer = value;
    } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
      integer = BigInt(value);
    } else if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
      integer = BigInt(value);
    } else {
      throw new Error(code);
    }
  } catch {
    throw new Error(`${code}:${String(value)}`);
  }
  if (integer < 0n || integer > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${code}:${String(value)}`);
  }
  return Number(integer);
};

// A lone surrogate has no UTF-8 encoding: msgpackr writes it as bytes the Rust
// engine refuses to decode, so the two engines would split on one string.
export const requireString = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || value.length === 0 || !isWellFormed(value)) throw new Error(code);
  return value;
};

/** An id, a hash or an address has one spelling: anything else is refused where it enters, not where it is used. */
export const requireLowerHex = (value: unknown, bytes: number, code: string): string => {
  const text = requireString(value, code);
  if (text.length !== 2 + bytes * 2 || !/^0x[0-9a-f]+$/.test(text)) throw new Error(code);
  return text;
};

/** A Hanko is hashed into the Account leaf as text, so it has one spelling too. */
export const requireHanko = (value: unknown, code: string): string => {
  const text = requireString(value, code);
  if (!/^0x(?:[0-9a-f]{2})+$/.test(text)) throw new Error(code);
  return text;
};

export const requireBoolean = (value: unknown, code: string): boolean => {
  if (typeof value !== 'boolean') throw new Error(code);
  return value;
};

export const requireFiniteNumber = (
  value: unknown,
  code: string,
  minimum?: number,
): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || (minimum !== undefined && value < minimum)) {
    throw new Error(code);
  }
  return value;
};

export const requireBigInt = (
  value: unknown,
  code: string,
  minimum?: bigint,
): bigint => {
  if (typeof value !== 'bigint' || (minimum !== undefined && value < minimum)) throw new Error(code);
  return value;
};

/** Money is a 256-bit word on chain; a wider number only fails later, inside a commit. */
export const requireChainAmount = (value: unknown, code: string): bigint => {
  const amount = requireBigInt(value, code);
  if (amount > UINT256_MAX || amount < -UINT256_MAX) throw new Error(`${code}_DOMAIN`);
  return amount;
};

export const requireBytes = (value: unknown, code: string, length?: number): Uint8Array => {
  if (!(value instanceof Uint8Array) || (length !== undefined && value.byteLength !== length)) throw new Error(code);
  return value;
};

export const requireArray = (value: unknown, code: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(code);
  return value;
};

export const requireMap = (value: unknown, code: string): Map<unknown, unknown> => {
  if (!(value instanceof Map)) throw new Error(code);
  return value;
};

export const requireStringArray = (value: unknown, code: string): string[] =>
  Array.from(requireArray(value, code), (entry, index) => requireString(entry, `${code}_${index}`));

export const validateStringMap = (
  value: unknown,
  code: string,
  validateValue: (entry: unknown, code: string) => void,
): void => {
  for (const [key, entry] of requireMap(value, code)) {
    const normalizedKey = requireString(key, `${code}_KEY`);
    validateValue(entry, `${code}_${normalizedKey}`);
  }
};

export const validateStorageSafeValue = (
  value: unknown,
  code: string,
  ancestors: object[] = [],
): void => {
  if (value === null || value === undefined || typeof value === 'boolean') return;
  // Both engines must read back what either one stores: text needs a UTF-8
  // encoding, and no protocol integer is wider than Uint768.
  if (typeof value === 'string') {
    if (!isWellFormed(value)) throw new Error(code);
    return;
  }
  if (typeof value === 'bigint') {
    if (value > UINT768_MAX || value < -UINT768_MAX) throw new Error(code);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(code);
    return;
  }
  if (typeof value !== 'object' || typeof value === 'function' || typeof value === 'symbol') throw new Error(code);
  if (value instanceof Uint8Array) return;
  if (ancestors.includes(value)) throw new Error(`${code}_CYCLE`);
  const nextAncestors = [...ancestors, value];
  if (Array.isArray(value)) {
    value.forEach((entry, index) => validateStorageSafeValue(entry, `${code}_${index}`, nextAncestors));
    return;
  }
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      validateStorageSafeValue(key, `${code}_MAP_KEY`, nextAncestors);
      validateStorageSafeValue(entry, `${code}_MAP_VALUE`, nextAncestors);
    }
    return;
  }
  if (value instanceof Set) {
    for (const entry of value) validateStorageSafeValue(entry, `${code}_SET_VALUE`, nextAncestors);
    return;
  }
  const record = requireBoundaryRecord(value, code);
  for (const [key, entry] of Object.entries(record)) {
    if (!isWellFormed(key)) throw new Error(code);
    validateStorageSafeValue(entry, `${code}_${key}`, nextAncestors);
  }
};
