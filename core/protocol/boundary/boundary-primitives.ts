import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../boundary-validation';

export { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys };

const MAX_STORAGE_DEPTH = 64;

const assertDenseArray = (value: unknown, code: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(code);
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) throw new Error(`${code}_SPARSE_${i}`);
  }
  return value;
};

export const requireString = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(code);
  return value;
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
  if (minimum !== undefined && (typeof minimum !== 'number' || !Number.isFinite(minimum))) {
    throw new Error(`${code}_MINIMUM_INVALID`);
  }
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
  if (minimum !== undefined && typeof minimum !== 'bigint') {
    throw new Error(`${code}_MINIMUM_INVALID`);
  }
  if (typeof value !== 'bigint' || (minimum !== undefined && value < minimum)) throw new Error(code);
  return value;
};

export const requireBytes = (value: unknown, code: string, length?: number): Uint8Array => {
  if (length !== undefined && (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0)) {
    throw new Error(`${code}_LENGTH_INVALID`);
  }
  if (!(value instanceof Uint8Array) || (length !== undefined && value.byteLength !== length)) throw new Error(code);
  return value;
};

export const requireArray = (value: unknown, code: string): unknown[] =>
  assertDenseArray(value, code);

export const requireMap = (value: unknown, code: string): Map<unknown, unknown> => {
  if (!(value instanceof Map)) throw new Error(code);
  return value;
};

export const requireStringArray = (value: unknown, code: string): string[] => {
  const arr = requireArray(value, code);
  const result: string[] = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    result[i] = requireString(arr[i], `${code}_${i}`);
  }
  return result;
};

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
  if (
    value === null || value === undefined ||
    typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint'
  ) return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(code);
    return;
  }
  if (typeof value !== 'object' || typeof value === 'function' || typeof value === 'symbol') throw new Error(code);
  if (value instanceof Uint8Array) return;
  if (ancestors.includes(value)) throw new Error(`${code}_CYCLE`);
  if (ancestors.length >= MAX_STORAGE_DEPTH) throw new Error(`${code}_MAX_DEPTH`);
  const nextAncestors = [...ancestors, value];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new Error(`${code}_SPARSE_${i}`);
      validateStorageSafeValue(value[i], `${code}_${i}`, nextAncestors);
    }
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
    validateStorageSafeValue(entry, `${code}_${key}`, nextAncestors);
  }
};
