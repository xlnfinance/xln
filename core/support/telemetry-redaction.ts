const REDACTED = '[REDACTED]';

/** Names of values that open something. `XLN_QA_ADMIN_TOKEN`, `admin-token` and `adminToken` are one name. */
export const CREDENTIAL_NAME_PATTERN = String.raw`(?:[A-Za-z0-9]+_)*(?:` + [
  'authorization', 'pass(?:word|phrase)', 'mnemonic', 'secret', '(?:api|auth|private|priv|signing)[ _-]?key',
  '(?:(?:admin|access|refresh|read|write|bearer|auth|control|reset|session|import|csrf|operator|owner|spend|qa)[ _-]?)?token',
  'jwt', 'x-xln-qa-token',
  '(?:(?:runtime|watch|(?:radapter[ _-]?)?auth)[ _-]?)?seed',
].join('|') + ')';

/** `https://user:pass@host` and `https://token@host`: whatever stands before the host is a credential. */
export const redactUrlCredentials = (value: string): string =>
  value
    .replace(/(:\/\/)[^\s/?#@"']+@/g, `$1${REDACTED}@`)
    .replace(/([?&](?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|session[_-]?token|auth[_-]?token|auth|password|passphrase|secret|jwt|key)=)[^&#\s"']+/gi, `$1${REDACTED}`)
    .replace(/(\/(?:v\d+|rpc|ws)\/)[A-Za-z0-9_-]{20,}/gi, `$1${REDACTED}`);

const NAME = String.raw`(?:${CREDENTIAL_NAME_PATTERN}|[A-Za-z0-9_]*(?:seed|secret|hanko(?:[ _-]?data)?|ciphertext|signature|mnemonic|pass(?:word|phrase)|priv(?:ate)?key|apikey|authkey|preimage|funderkey|operatortoken|xlncontroltoken))`;
const SENSITIVE_NAME = new RegExp(`^${NAME}$`, 'i');
const SENSITIVE_PAYLOAD_KEYS = new Set([
  'encryptedpayload', 'finalarguments', 'initialarguments', 'input', 'rawinput', 'rawpayload',
  'signatures', 'supportervotes', 'collectedsigs', 'hashprecommits', 'rawtransaction',
  'competingtransactions', 'canonicalinput', 'authkey', 'apikey', 'cookie', 'operatortoken',
  'sessionkeys', 'xlncontroltoken', 'sessiontoken', 'authtoken', 'jwt', 'signingkey', 'xxlnqatoken', 'preimage', 'funderkey',
]);
const SAFE_KEY_NAMES = new Set([
  'tokens', 'tokenid', 'tokenids', 'tokenaddress', 'tokensymbol', 'tokendecimals', 'tokenname', 'tokencount',
  'entityid', 'entityids', 'accountid', 'accountids', 'counterpartyid', 'counterpartyentityid',
  'hubentityid', 'ownerentityid', 'sourceentityid', 'targetentityid', 'fromentityid', 'toentityid',
  'signerid', 'publickey', 'fromencryptionpubkey', 'pairkey', 'routekey', 'replicakey', 'lookupkey',
  'inputindex', 'inputcount', 'hashlock', 'accountsroot', 'accountstateroot', 'entitystatehash',
  'runtimestatehash', 'boardhash', 'profilehash', 'prestatehash', 'statehash', 'prevframehash',
  'framehash', 'txhash', 'offerid', 'lockid', 'payloaddigest', 'codehash', 'githead',
  'source', 'target', 'hash', 'counterparty', 'entity', 'account', 'from', 'to',
  'leftentity', 'rightentity', 'envelopehash', 'fullhash', 'partialroot',
  'routehash', 'claimhash', 'jblockhash', 'trustedgatewayentityid',
  'runtimeid', 'peerruntimeid', 'sourceruntimeid', 'batchhash', 'proofbodyhash', 'disputehash',
  'settlementhash', 'workspacehash', 'ladderhash', 'orderid', 'routeid', 'positionid',
]);
const PLURAL_PARENT_KEY: Record<string, string> = {
  entityids: 'entityid',
  accountids: 'accountid',
  tokenids: 'tokenid',
  route: 'entityid',
};
const normalizeKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');
const isSafeKey = (key: string): boolean => {
  const norm = normalizeKey(key);
  return SAFE_KEY_NAMES.has(norm) || norm.endsWith('tokenid') || norm.endsWith('keyid');
};
export const getTelemetryArrayChildKey = (key: string): string =>
  PLURAL_PARENT_KEY[normalizeKey(key)] ?? (isSafeKey(key) ? key : '');
const isSensitiveKey = (key: string): boolean => {
  if (!key || isSafeKey(key)) return false;
  const norm = normalizeKey(key);
  if (SENSITIVE_PAYLOAD_KEYS.has(norm)) return true;
  if (SENSITIVE_NAME.test(key)) return true;
  return /(?:hanko|secret|preimage|mnemonic|passphrase|password|priv(?:ate)?key|funderkey|seed|signature|ciphertext|encrypted|rawtransaction|rawinput|rawpayload|authkey|authorization|bearer|apikey|cookie|operatortoken|sessionkeys|xlncontroltoken|(?:admin|access|refresh|read|write|bearer|auth|control|reset|session|import|csrf|operator|owner|spend)token)/.test(norm);
};

/**
 * JSON inside a string, also when it was quoted twice: the value goes, the text stays readable.
 * A peer may choose the text, so every repetition that can fail is bounded.
 */
export const jsonFieldRedactor = (namePattern: string): ((value: string) => string) => {
  const field = new RegExp(
    String.raw`(\\{0,7}["'])(${namePattern})\1(\s{0,9}:\s{0,9})` +
      String.raw`(?:(\\{0,7}["'])(?:(?!\4)(?:\\.|[^\\]))*(?:\4|\\?$)|\[[^\]]{0,4096}\]|[^\s,;{}[\]]+)`,
    'gi',
  );
  return value => value.replace(field, (_match, quote: string, name: string, colon: string) =>
    `${quote}${name}${quote}${colon}${quote}${REDACTED}${quote}`);
};
const redactJsonFields = jsonFieldRedactor(NAME);
const PLAIN_FIELD = new RegExp(
  String.raw`\b(${NAME})\s*[:=]\s*(?:"[^"]*(?:"|\\?$)|'[^']*(?:'|\\?$)|(?:(?:basic|bearer)\s+)?[^\s,;]+)`,
  'gi',
);
const MNEMONIC_PHRASE = /\b(mnemonic|seed|passphrase)\s*[:=]\s*(?:"[^"]*(?:"|\\?$)|'[^']*(?:'|\\?$)|[a-z]+(?:\s+[a-z]+){2,23})/gi;
const LONG_HEX = /\b0x[0-9a-fA-F]{64,}\b/g;

const PUBLIC_HEX_PREFIX_CODE = /(?:^|[\s,;([{'"=]|[^A-Z0-9_]:)([A-Z][A-Z0-9_]{2,}(?::[A-Z][A-Z0-9_]{2,}){0,8}):$/;
const SENSITIVE_HEX_CODE = /(?:SECRET|SEED|PREIMAGE|KEY)/;
const PUBLIC_HEX_PREFIX_LABEL = /(?:^|[\s,:;([{'"])(?:entity(?:Id)?|account(?:Id)?|counterparty(?:Id|EntityId)?|hub(?:EntityId)?|owner(?:EntityId)?|source(?:EntityId)?|target(?:EntityId)?|from(?:EntityId)?|to(?:EntityId)?|peer(?:RuntimeId)?|runtimeId|hash|frameHash|txHash|stateHash|boardHash|profileHash|root|offerId|lockId|orderId|routeId)\s*[:=]\s*$/i;

const scrubHex = (value: string): string =>
  value.replace(LONG_HEX, (hex, offset: number, full: string) => {
    // Preserve exact 32-byte public IDs/digests directly following a safe uppercase error code
    // or safe public field label; never preserve SECRET/SEED/PREIMAGE/KEY codes or >32-byte blobs.
    if (hex.length === 66) {
      const before = full.slice(Math.max(0, offset - 64), offset);
      const codeMatch = PUBLIC_HEX_PREFIX_CODE.exec(before);
      const code = codeMatch?.[1];
      if ((code !== undefined && !SENSITIVE_HEX_CODE.test(code)) || PUBLIC_HEX_PREFIX_LABEL.test(before)) return hex;
    }
    return `${hex.slice(0, 8)}…${hex.slice(-4)}`;
  });

const redactText = (value: string, allowExactPublicHex = false): string => {
  if (allowExactPublicHex && /^0x[0-9a-fA-F]{64}$/.test(value)) return value;
  return scrubHex(
    redactJsonFields(redactUrlCredentials(value))
      .replace(/\bxlnra1\.[A-Za-z0-9._-]+/g, REDACTED)
      .replace(/\b(Bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`)
      .replace(MNEMONIC_PHRASE, `$1=${REDACTED}`)
      .replace(PLAIN_FIELD, `$1=${REDACTED}`),
  );
};

const redactObject = (value: object, depth: number, ancestors: object[]): unknown => {
  if (ancestors.includes(value)) return '[CYCLE]';
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : '[INVALID_DATE]';
  }
  if (value instanceof Error) {
    const nextAncestors = [...ancestors, value];
    const cause = (value as { cause?: unknown }).cause;
    return {
      name: value.name,
      message: redactText(value.message),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
      ...(cause !== undefined ? { cause: redactValueInner(cause, '', depth + 1, nextAncestors) } : {}),
    };
  }
  if (value instanceof Uint8Array) return `[BINARY_REDACTED:${value.byteLength}]`;
  const nextAncestors = [...ancestors, value];
  if (Array.isArray(value)) {
    return value.slice(0, 200).map(entry => redactValueInner(entry, '', depth + 1, nextAncestors));
  }
  if (value instanceof Set) {
    return Array.from(value.values()).slice(0, 200).map(entry => redactValueInner(entry, '', depth + 1, nextAncestors));
  }
  if (value instanceof Map) {
    return Array.from(value.entries()).slice(0, 200).map(([entryKey, entryValue]) => [
      redactValueInner(entryKey, '', depth + 1, nextAncestors),
      redactValueInner(entryValue, String(entryKey), depth + 1, nextAncestors),
    ]);
  }
  try {
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryKey === '__xlnType') continue;
      if (Array.isArray(entryValue)) {
        const childKey = getTelemetryArrayChildKey(entryKey);
        out[entryKey] = isSensitiveKey(entryKey)
          ? REDACTED
          : entryValue.slice(0, 200).map(item => redactValueInner(item, childKey, depth + 1, nextAncestors));
      } else {
        out[entryKey] = redactValueInner(entryValue, entryKey, depth + 1, nextAncestors);
      }
    }
    return out;
  } catch {
    return '[UNREADABLE_OBJECT]';
  }
};

const redactValueInner = (value: unknown, key: string, depth: number, ancestors: object[]): unknown => {
  if (isSensitiveKey(key)) return REDACTED;
  if (typeof value === 'string') return redactText(value, Boolean(key) && isSafeKey(key));
  if (
    value === null
    || value === undefined
    || typeof value === 'number'
    || typeof value === 'boolean'
    || typeof value === 'bigint'
  ) return value;
  if (depth >= 12) return '[DEPTH_LIMIT]';
  if (typeof value === 'object') return redactObject(value, depth, ancestors);
  return redactText(String(value));
};

export const isTelemetrySensitiveKey = isSensitiveKey;

export const redactTelemetryValue = (value: unknown, key = '', depth = 0): unknown =>
  redactValueInner(value, key, depth, []);
