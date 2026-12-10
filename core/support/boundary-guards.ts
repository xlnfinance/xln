/** Shared boundary guards for storage and wire decoders. */

const MAX_SLEEP_MS = 2_147_483_647;

const safeText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return '[unformattable]';
  }
};

export const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export const record = (value: unknown, code: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(safeText(code));
  return value;
};

export const exactKeys = (value: Record<string, unknown>, expected: readonly string[], code: string): void => {
  const safeCode = safeText(code);
  if (!isRecord(value)) {
    throw new Error(`${safeCode}_FIELDS:non-record`);
  }
  if (!Array.isArray(expected)) {
    throw new Error(`${safeCode}_EXPECTED_KEYS_INVALID`);
  }
  const seen = new Set<string>();
  const sorted: string[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    if (!Object.hasOwn(expected, index)) {
      throw new Error(`${safeCode}_EXPECTED_KEYS_INVALID`);
    }
    const key = expected[index];
    if (typeof key !== 'string' || seen.has(key)) {
      throw new Error(`${safeCode}_EXPECTED_KEYS_INVALID`);
    }
    seen.add(key);
    sorted.push(key);
  }
  sorted.sort();
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${safeCode}_FIELDS:symbol-keys`);
  }
  const actual = Object.keys(value).sort();
  if (actual.length !== sorted.length || actual.some((key, index) => key !== sorted[index])) {
    throw new Error(`${safeCode}_FIELDS:${actual.join(',')}`);
  }
};

export const normalizeEntityRef = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

export const sleep = (ms: number): Promise<void> => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > MAX_SLEEP_MS) {
    return Promise.reject(new RangeError('SLEEP_DURATION_INVALID'));
  }
  return new Promise(resolve => setTimeout(resolve, ms));
};

export const hasNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export const errorMessage = (error: unknown): string =>
  error instanceof Error && typeof error.message === 'string' ? error.message : safeText(error);

export const raisePrefixedError = (prefix: string, code: string, detail = ''): never => {
  const safeDetail = detail === '' ? '' : safeText(detail);
  throw new Error(`${safeText(prefix)}_${safeText(code)}${safeDetail ? `:${safeDetail}` : ''}`);
};
