import { safeStringify } from '../serialization';

const safeFormatValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

export class FinancialDataCorruptionError extends Error {
  constructor(message: string, context?: Record<string, unknown>) {
    super(`🚨 FINANCIAL-SAFETY VIOLATION: ${message}`);
    this.name = 'FinancialDataCorruptionError';
    if (!context) return;
    try {
      this.message += `\nContext: ${safeStringify(context)}`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : safeFormatValue(error);
      this.message += `\nContext: [Unserializable: ${detail}]`;
    }
  }
}

export class TypeSafetyViolationError extends Error {
  constructor(message: string, value?: unknown) {
    super(`🛡️ TYPE-SAFETY VIOLATION: ${message}`);
    this.name = 'TypeSafetyViolationError';
    if (value !== undefined) {
      this.message += `\nReceived: ${typeof value} = ${safeFormatValue(value)}`;
    }
  }
}

export const validateString = (value: unknown, fieldName: string): string => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeSafetyViolationError(`${fieldName} must be a non-empty string`, value);
  }
  return value;
};

export const validateNumber = (value: unknown, fieldName: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeSafetyViolationError(`${fieldName} must be a finite number`, value);
  }
  return value;
};

export const validateObject = (
  value: unknown,
  fieldName: string,
): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeSafetyViolationError(`${fieldName} must be a non-null object`, value);
  }
  return value as Record<string, unknown>;
};

export const validateArray = <T>(value: unknown, fieldName: string): T[] => {
  if (!Array.isArray(value)) {
    throw new TypeSafetyViolationError(`${fieldName} must be an array`, value);
  }
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) {
      throw new TypeSafetyViolationError(`${fieldName} must be a dense array (hole at index ${i})`);
    }
  }
  return value;
};

export const validateMapInstance = (
  value: unknown,
  fieldName: string,
): Map<unknown, unknown> => {
  if (!(value instanceof Map)) {
    throw new TypeSafetyViolationError(`${fieldName} must be a Map`, value);
  }
  return value;
};

export const rejectUnexpectedKeys = (
  value: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): void => {
  const record = validateObject(value, context);
  const allowedList = validateArray<string>(allowed, `${context}.allowedKeys`);
  const allowedSet = new Set<string>();
  for (const key of allowedList) {
    if (typeof key !== 'string') {
      throw new TypeSafetyViolationError(`${context}.allowedKeys must contain only strings`, key);
    }
    allowedSet.add(key);
  }
  for (const sym of Object.getOwnPropertySymbols(record)) {
    throw new FinancialDataCorruptionError(`${context} has unexpected symbol key "${sym.toString()}"`);
  }
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new FinancialDataCorruptionError(`${context} has unexpected key "${key}"`);
    }
  }
};
