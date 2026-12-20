/** Clone one bounded protocol value without relying on proxy-hostile structuredClone. */

const cloneValue = (value: unknown, active: Set<object>, code: string): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (active.has(value)) throw new Error(`${code}_CYCLE`);
  active.add(value);
  try {
    if (value instanceof Uint8Array) return Uint8Array.from(value);
    if (Array.isArray(value)) {
      const result = new Array<unknown>(value.length);
      for (let i = 0; i < result.length; i++) result[i] = cloneValue(value[i], active, code);
      return result;
    }
    if (value instanceof Map) {
      const result = new Map();
      for (const [key, entry] of value) result.set(cloneValue(key, active, code), cloneValue(entry, active, code));
      return result;
    }
    if (value instanceof Set) {
      const result = new Set();
      for (const entry of value) result.add(cloneValue(entry, active, code));
      return result;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${code}_UNSUPPORTED:${prototype?.constructor?.name ?? 'unknown'}`);
    }
    const cloned = Object.create(prototype) as Record<string, unknown>;
    // Symbol-keyed process capabilities are deliberately not protocol bytes.
    for (const key of Object.keys(value)) {
      cloned[key] = cloneValue((value as Record<string, unknown>)[key], active, code);
    }
    return cloned;
  } finally {
    active.delete(value);
  }
};

export const cloneIsolatedProtocolValue = <T>(
  value: T,
  code = 'PROTOCOL_VALUE_CLONE',
): T => cloneValue(value, new Set(), code) as T;
