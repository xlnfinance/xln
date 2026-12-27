/** Recursive secret-redaction projection matching `compact-view.ts` policy for Merkle Explorer reads. */

const SECRET_KEY_PATTERN = /seed|privatekey|mnemonic|secret|encprivkey/i;

const COMPACT_REDACTED_KEYS: ReadonlySet<string> = new Set([
  'encodedbatch',
  'rawtransaction',
  'competingtransactions',
  'starterinitialarguments',
  'startercounterarguments',
  'starterarguments',
  'otherarguments',
  'sig',
  'reveals',
]);

const PUBLIC_SECRET_METADATA_KEYS: ReadonlySet<string> = new Set([
  'secrethash',
  'hassecret',
  'secretdigest',
  'secretackpending',
  'secretackstartedat',
  'secretackdeadlineat',
  'secretcount',
  'secretlen',
  'secretlength',
  'secretid',
  'secretpresent',
  'secretknown',
  'secretrequired',
  'revealsecrets',
]);

export const isSecretKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  if (PUBLIC_SECRET_METADATA_KEYS.has(lower)) return false;
  return SECRET_KEY_PATTERN.test(key);
};

export const isSensitiveKey = (key: string): boolean =>
  isSecretKey(key) || COMPACT_REDACTED_KEYS.has(key.toLowerCase());

export const REDACTED_SECRET_SEED = '[REDACTED_SECRET_SEED]';
export const REDACTED_VALUE = '[redacted]';

const isNonEmptySensitiveValue = (value: unknown): boolean => {
  if (typeof value === 'string') return value.length > 0 && value !== '0x';
  if (value instanceof Uint8Array) return value.byteLength > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return false;
};

const isPlainObject = (value: object): value is Record<string, unknown> => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

type RedactResult = Readonly<{ value: unknown; redacted: boolean }>;

const redactEntryValue = (key: string, value: unknown, seen: Set<object>): RedactResult => {
  if (isSecretKey(key)) {
    if (value === null || value === undefined || value === '' || value === false) {
      return { value, redacted: false };
    }
    if (value instanceof Uint8Array && value.byteLength === 0) return { value, redacted: false };
    if (Array.isArray(value) && value.length === 0) return { value, redacted: false };
    return { value: REDACTED_SECRET_SEED, redacted: true };
  }
  if (COMPACT_REDACTED_KEYS.has(key.toLowerCase()) && isNonEmptySensitiveValue(value)) {
    return { value: REDACTED_VALUE, redacted: true };
  }
  return redactInternal(value, seen);
};

const redactInternal = (value: unknown, seen: Set<object>): RedactResult => {
  if (value === null || typeof value !== 'object') return { value, redacted: false };
  if (value instanceof Uint8Array || value instanceof Date || value instanceof RegExp) {
    return { value, redacted: false };
  }
  if (seen.has(value)) return { value, redacted: false };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let redacted = false;
      const out = value.map(item => {
        const next = redactInternal(item, seen);
        if (next.redacted) redacted = true;
        return next.value;
      });
      return { value: redacted ? out : value, redacted };
    }

    if (value instanceof Map) {
      let redacted = false;
      const out = new Map<unknown, unknown>();
      for (const [k, v] of value.entries()) {
        const keyLabel = typeof k === 'string' ? k : '';
        const next = keyLabel ? redactEntryValue(keyLabel, v, seen) : redactInternal(v, seen);
        if (next.redacted) redacted = true;
        out.set(k, next.value);
      }
      return { value: redacted ? out : value, redacted };
    }

    if (value instanceof Set) {
      let redacted = false;
      const out = new Set<unknown>();
      for (const item of value.values()) {
        const next = redactInternal(item, seen);
        if (next.redacted) redacted = true;
        out.add(next.value);
      }
      return { value: redacted ? out : value, redacted };
    }

    if (!isPlainObject(value)) return { value, redacted: false };

    let redacted = false;
    const isCrossPullClose = value['type'] === 'cross_pull_close';
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (isCrossPullClose && key === 'data' && entryValue && typeof entryValue === 'object' && isPlainObject(entryValue)) {
        const nested = redactInternal(entryValue, seen);
        const dataRec = nested.value as Record<string, unknown>;
        if (Object.hasOwn(dataRec, 'binary') && isNonEmptySensitiveValue(dataRec['binary'])) {
          out[key] = { ...dataRec, binary: REDACTED_VALUE };
          redacted = true;
          continue;
        }
        if (nested.redacted) redacted = true;
        out[key] = nested.value;
        continue;
      }
      const next = redactEntryValue(key, entryValue, seen);
      if (next.redacted) redacted = true;
      out[key] = next.value;
    }
    return { value: redacted ? out : value, redacted };
  } finally {
    seen.delete(value);
  }
};

export const redactMerkleValue = (value: unknown, includeSecrets: boolean): RedactResult => {
  if (includeSecrets) return { value, redacted: false };
  return redactInternal(value, new Set<object>());
};
