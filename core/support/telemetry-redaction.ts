const REDACTED = '[REDACTED]';

/** Names of values that open something. `XLN_QA_ADMIN_TOKEN`, `admin-token` and `adminToken` are one name. */
export const CREDENTIAL_NAME_PATTERN = String.raw`(?:[A-Za-z0-9]+_)*(?:` + [
  'authorization', 'pass(?:word|phrase)', 'mnemonic', 'secret', '(?:api|auth|private|priv)[ _-]?key',
  '(?:(?:admin|access|refresh|read|bearer)[ _-]?)?token', '(?:(?:runtime|watch|(?:radapter[ _-]?)?auth)[ _-]?)?seed',
].join('|') + ')';

/** `https://user:pass@host` and `https://token@host`: whatever stands before the host is a credential. */
export const redactUrlCredentials = (value: string): string =>
  value.replace(/(:\/\/)[^\s/?#@"']+@/g, `$1${REDACTED}@`);

const NAME = String.raw`(?:${CREDENTIAL_NAME_PATTERN}|hanko(?:[ _-]?data)?|ciphertext|signature)`;
const SENSITIVE_NAME = new RegExp(`^${NAME}$`, 'i');
const SENSITIVE_PAYLOAD_KEYS = new Set([
  'encryptedpayload', 'finalarguments', 'initialarguments', 'input', 'rawinput', 'rawpayload', 'signatures',
]);
const isSensitiveKey = (key: string): boolean =>
  SENSITIVE_NAME.test(key) || SENSITIVE_PAYLOAD_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''));

/**
 * JSON inside a string, also when it was quoted twice: the value goes, the text stays readable.
 * A peer may choose the text, so every repetition that can fail is bounded.
 */
export const jsonFieldRedactor = (namePattern: string): ((value: string) => string) => {
  const field = new RegExp(
    String.raw`(\\{0,7}["'])(${namePattern})\1(\s{0,9}:\s{0,9})` +
      String.raw`(?:(\\{0,7}["'])(?:(?!\4)(?:\\.|[^\\]))*\4|\[[^\]]{0,4096}\]|[^\s,;{}[\]]+)`,
    'gi',
  );
  return value => value.replace(field, (_match, quote: string, name: string, colon: string) =>
    `${quote}${name}${quote}${colon}${quote}${REDACTED}${quote}`);
};
const redactJsonFields = jsonFieldRedactor(NAME);
const PLAIN_FIELD = new RegExp(
  String.raw`\b(${NAME})\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:(?:basic|bearer)\s+)?[^\s,;]+)`,
  'gi',
);

const redactText = (value: string): string => redactJsonFields(redactUrlCredentials(value))
  .replace(/\bxlnra1\.[A-Za-z0-9._-]+/g, REDACTED)
  .replace(/\b(Bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
  .replace(PLAIN_FIELD, `$1=${REDACTED}`);

export const redactTelemetryValue = (value: unknown, key = '', depth = 0): unknown => {
  if (isSensitiveKey(key)) return REDACTED;
  if (typeof value === 'string') return redactText(value);
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) return value;
  if (depth >= 12) return '[DEPTH_LIMIT]';
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
    };
  }
  if (value instanceof Uint8Array) return `[BINARY_REDACTED:${value.byteLength}]`;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((entry) => redactTelemetryValue(entry, '', depth + 1));
  }
  if (value instanceof Map) {
    return Array.from(value.entries()).slice(0, 200).map(([entryKey, entryValue]) => [
      redactTelemetryValue(entryKey, '', depth + 1),
      redactTelemetryValue(entryValue, String(entryKey), depth + 1),
    ]);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactTelemetryValue(entryValue, entryKey, depth + 1),
      ]),
    );
  }
  return redactText(String(value));
};
