const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'accesstoken',
  'apikey',
  'authkey',
  'authorization',
  'bearertoken',
  'ciphertext',
  'cookie',
  'encryptedpayload',
  'finalarguments',
  'hanko',
  'hankodata',
  'initialarguments',
  'input',
  'mnemonic',
  'passphrase',
  'password',
  'privatekey',
  'privkey',
  'rawinput',
  'rawpayload',
  'refreshtoken',
  'runtimeseed',
  'seed',
  'secret',
  'sessiontoken',
  'setcookie',
  'signature',
  'signatures',
  'token',
  'watchseed',
  'xapikey',
]);

const safeToString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
};

const normalizedKey = (value: unknown): string =>
  safeToString(value).toLowerCase().replace(/[^a-z0-9]/g, '');

const redactText = (value: string): string => value
  .replace(/\bxlnra1\.[A-Za-z0-9._-]+/g, REDACTED)
  .replace(/\b(Bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
  .replace(
    /\b(mnemonic|private[ _-]?key|priv[ _-]?key|runtime[ _-]?seed|watch[ _-]?seed|seed|auth[ _-]?key|authorization|bearer[ _-]?token|access[ _-]?token|refresh[ _-]?token|session[ _-]?token|api[ _-]?key|password|passphrase|token|hanko(?:[ _-]?data)?|ciphertext|secret|signature)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    `$1=${REDACTED}`,
  );

export const redactTelemetryValue = (value: unknown, key = '', depth = 0): unknown => {
  if (SENSITIVE_KEYS.has(normalizedKey(key))) return REDACTED;
  if (typeof value === 'string') return redactText(value);
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) return value;
  const safeDepth = typeof depth === 'number' && Number.isFinite(depth) && depth >= 0 ? depth : 12;
  if (safeDepth >= 12) return '[DEPTH_LIMIT]';
  if (value instanceof Error) {
    const errWithCause = value as Error & { cause?: unknown };
    return {
      name: value.name,
      message: redactText(value.message),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
      ...(errWithCause.cause !== undefined
        ? { cause: redactTelemetryValue(errWithCause.cause, '', safeDepth + 1) }
        : {}),
    };
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return `[BINARY_REDACTED:${value.byteLength}]`;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((entry) => redactTelemetryValue(entry, '', safeDepth + 1));
  }
  if (value instanceof Map) {
    return Array.from(value.entries()).slice(0, 200).map(([entryKey, entryValue]) => [
      redactTelemetryValue(entryKey, '', safeDepth + 1),
      redactTelemetryValue(entryValue, safeToString(entryKey), safeDepth + 1),
    ]);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).slice(0, 200).map(([entryKey, entryValue]) => [
        entryKey,
        redactTelemetryValue(entryValue, entryKey, safeDepth + 1),
      ]),
    );
  }
  return redactText(safeToString(value));
};
