/** Shared boundary guards for storage and wire decoders. */

const safeString = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Map);

export const record = (value: unknown, code: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(code);
  return value;
};

export const exactKeys = (value: Record<string, unknown>, expected: readonly string[], code: string): void => {
  if (!isRecord(value)) throw new Error(code);
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  if (actual.length !== sorted.length || actual.some((key, index) => key !== sorted[index])) {
    throw new Error(`${code}_FIELDS:${actual.join(',')}`);
  }
};

export const normalizeEntityRef = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export const hasNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : safeString(error);

export const raisePrefixedError = (prefix: string, code: string, detail = ''): never => {
  throw new Error(`${prefix}_${code}${detail ? `:${detail}` : ''}`);
};
