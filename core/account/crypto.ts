/**
 * Real cryptographic signatures for account consensus.
 * Canonical signerId is EOA address (lowercase). Keys are loaded via registerSignerKey.
 */
import { haltRuntimeFailure } from '../protocol/errors/failure-taxonomy';

import { cryptoSignPoolEnabled, ECDSA_SIGNATURE_BYTES, signDigestsBatchOnPool } from '../protocol/crypto/crypto-pool';
import { RecencyMemo } from '../support/collections/recency-memo';
import * as secp256k1 from '@noble/secp256k1';
import { countOpWithSite, OP_COUNTERS_ENABLED } from '../support/performance/op-counters';
import { getPerfMs } from '../support/time';
import { runtimeIsBrowser } from '../support/process/runtime-process';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { HDNodeWallet, getIndexedAccountPath, getBytes, keccak256 } from 'ethers';
import { Buffer } from 'buffer';
import * as bip39 from 'bip39';

type RuntimeGlobal = typeof globalThis & {
  Bun?: unknown;
  Buffer?: typeof Buffer;
};

type NativeSecp256k1 = {
  ecdsaSign(message: Uint8Array, privateKey: Uint8Array): { signature: Uint8Array; recid: number };
  ecdsaRecover(signature: Uint8Array, recid: number, message: Uint8Array, compressed: boolean): Uint8Array;
  ecdsaVerify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
};

type SignerKeyEnv = {
  runtimeSeed?: Uint8Array | string | null | undefined;
  quietRuntimeLogs?: boolean | undefined;
};

type SignerKeyScope = SignerKeyEnv | Uint8Array | string;

type NumericSignerKey = {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  address: string;
};

type SignerKeyStore = {
  privateKeys: Map<string, Uint8Array>;
  publicKeys: Map<string, Uint8Array>;
  addresses: Map<string, string>;
  numericKeys: Map<string, NumericSignerKey>;
  mnemonic?: string;
};

let nativeSecp256k1: NativeSecp256k1 | undefined;
// Node ESM has no global require. Resolve dependencies from the server host's
// installation directory in both ESM and CommonJS. Browser windows and workers
// never enter the host loader; an incomplete server installation fails loudly.
const serverRequire = runtimeIsBrowser
  ? undefined
  : process.getBuiltinModule('module').createRequire(process.getBuiltinModule('path').resolve('package.json'));

const getNativeSecp256k1 = (): NativeSecp256k1 | null => {
  if (runtimeIsBrowser) return null;
  if (nativeSecp256k1 !== undefined) return nativeSecp256k1;
  if (!serverRequire) throw new Error('NATIVE_SECP256K1_REQUIRE_UNAVAILABLE');
  // The package index catches native-load failures and silently signs with
  // elliptic. Server authority must fail closed when its native addon is absent.
  nativeSecp256k1 = serverRequire('secp256k1/bindings') as NativeSecp256k1;
  return nativeSecp256k1;
};

// Configure @noble/secp256k1 HMAC (required for signing)
// Always install a sync HMAC implementation (Node/Bun native path, browser portable path).
const installHmacSync = () => {
  if (secp256k1.hashes.hmacSha256) return;
  if (!runtimeIsBrowser) {
    if (!serverRequire) throw new Error('SERVER_HMAC_REQUIRE_UNAVAILABLE');
    const crypto = serverRequire('crypto');
    secp256k1.hashes.hmacSha256 = (key: Uint8Array, message: Uint8Array) => {
      const hmac = crypto.createHmac('sha256', Buffer.from(key));
      hmac.update(Buffer.from(message));
      return new Uint8Array(hmac.digest());
    };
    return;
  }
  secp256k1.hashes.hmacSha256 = (key: Uint8Array, message: Uint8Array) => {
    return hmac(sha256, key, message);
  };
};
installHmacSync();
// Browser: deriveSignerKeySync uses noble hashes (no async required)

// Key material is scoped by the owning vault seed fingerprint. Multiple RuntimeReplica
// instances may coexist in one JS process, so a process-global address map
// would let one runtime sign or submit as another runtime's validator. The raw
// seed is never used as a map key and clearing one vault cannot affect another.
const signerKeyStores = new Map<string, SignerKeyStore>();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
// Ensure a full Buffer implementation exists before bip39 (Buffer.isBuffer is required).
const ensureGlobalBuffer = () => {
  const globalBuffer = (globalThis as RuntimeGlobal).Buffer;
  if (!globalBuffer || typeof globalBuffer.isBuffer !== 'function') {
    (globalThis as RuntimeGlobal).Buffer = Buffer;
  }
};

const toSeedBytes = (seed: Uint8Array | string): Uint8Array =>
  typeof seed === 'string' ? textEncoder.encode(seed) : seed;
const toSeedText = (seed: Uint8Array | string): string => (typeof seed === 'string' ? seed : textDecoder.decode(seed));

const seedFromScope = (scope: SignerKeyScope): Uint8Array | string | null => {
  if (typeof scope === 'string' || scope instanceof Uint8Array) return scope;
  return scope?.runtimeSeed ?? null;
};

const optionalScopeKeyUncached = (scope: SignerKeyScope): string | null => {
  const seed = seedFromScope(scope);
  if (seed === null || seed === undefined || toSeedBytes(seed).length === 0) return null;
  return bytesToHex(sha256(toSeedBytes(seed)));
};

// Every signer lookup hashed the seed again. The memo is keyed by the scope
// object (the Runtime context), never by the raw seed text, and re-derives if
// that object's seed field changes.
const scopeKeyMemo = new RecencyMemo<object, { seed: Uint8Array | string | null; key: string | null }>(256);
const optionalScopeKey = (scope: SignerKeyScope): string | null => {
  if (typeof scope === 'string' || scope === null || scope === undefined) return optionalScopeKeyUncached(scope);
  const seed = seedFromScope(scope);
  if (seed === null || seed === undefined) {
    scopeKeyMemo.delete(scope);
    return null;
  }
  const hit = scopeKeyMemo.get(scope);
  if (hit && hit.seed === seed) return hit.key;
  const key = optionalScopeKeyUncached(scope);
  scopeKeyMemo.set(scope, { seed, key });
  return key;
};

const scopeKey = (scope: SignerKeyScope): string => {
  const key = optionalScopeKey(scope);
  if (!key) throw new Error('SIGNER_KEY_SCOPE_REQUIRED: non-empty runtimeSeed/vault identity is required');
  return key;
};

const createSignerKeyStore = (): SignerKeyStore => ({
  privateKeys: new Map(),
  publicKeys: new Map(),
  addresses: new Map(),
  numericKeys: new Map(),
});

const getSignerKeyStore = (scope: SignerKeyScope): SignerKeyStore | null => {
  const key = optionalScopeKey(scope);
  return key ? signerKeyStores.get(key) ?? null : null;
};

const ensureSignerKeyStore = (scope: SignerKeyScope): SignerKeyStore => {
  const key = scopeKey(scope);
  const existing = signerKeyStores.get(key);
  if (existing) return existing;
  const created = createSignerKeyStore();
  signerKeyStores.set(key, created);
  return created;
};

// Signer numbers are one-based while the final non-hardened BIP-32 path leg is
// zero-based and strictly below 2^31. Every all-digit value outside this range
// is invalid: treating it as an HMAC label would silently select another key.
const MAX_SIGNER_NUMBER = '2147483648';

const signerIndexInvalid = (signerId: string): never => {
  throw new Error(
    `SIGNER_INDEX_INVALID: signerId "${signerId}" must be a canonical decimal integer from 1 to ${MAX_SIGNER_NUMBER}`,
  );
};

const parseSignerIndex = (signerId: string): number | null => {
  const trimmed = signerId.trim();
  if (/^s\d+$/.test(trimmed)) {
    throw new Error(`NONCANONICAL_SIGNER_PREFIX: signerId "${signerId}" must be numeric (e.g. "1")`);
  }
  if (!/^\d+$/.test(trimmed)) return null;
  if (
    trimmed.startsWith('0') ||
    trimmed.length > MAX_SIGNER_NUMBER.length ||
    (trimmed.length === MAX_SIGNER_NUMBER.length && trimmed > MAX_SIGNER_NUMBER)
  ) {
    return signerIndexInvalid(signerId);
  }
  return Number(trimmed) - 1;
};

const resolveMnemonic = (seed: Uint8Array | string): string => {
  ensureGlobalBuffer();
  const store = ensureSignerKeyStore(seed);
  const seedText = toSeedText(seed).trim();
  if (store.mnemonic) return store.mnemonic;

  const normalized = seedText.toLowerCase().replace(/\s+/g, ' ');
  if (bip39.validateMnemonic(normalized)) {
    store.mnemonic = normalized;
    return normalized;
  }

  const entropy = sha256(toSeedBytes(seedText));
  const mnemonic = bip39.entropyToMnemonic(bytesToHex(entropy));
  store.mnemonic = mnemonic;
  return mnemonic;
};

const deriveBip39Key = (
  seed: Uint8Array | string,
  index: number,
  root = HDNodeWallet.fromPhrase(resolveMnemonic(seed), undefined, 'm'),
): Uint8Array => {
  const path = getIndexedAccountPath(index);
  const wallet = root.derivePath(path);
  return getBytes(wallet.privateKey);
};

const isHexAddress = (value: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(value.trim());

/**
 * Derive signer private key from BrainVault master seed.
 * Numeric signer IDs (1-based) use BIP-39 + account path derivation.
 */
export function deriveSignerKeySync(masterSeed: Uint8Array | string, signerId: string): Uint8Array {
  const signerIndex = parseSignerIndex(signerId);
  if (signerIndex !== null) {
    return deriveBip39Key(masterSeed, signerIndex);
  }
  const message = textEncoder.encode(signerId);
  return hmac(sha256, toSeedBytes(masterSeed), message);
}

const privateKeyToAddress = (privateKey: Uint8Array): string => {
  const publicKey = secp256k1.getPublicKey(privateKey, false); // uncompressed 65 bytes
  const hash = keccak256(publicKey.slice(1));
  return `0x${hash.slice(-40)}`.toLowerCase();
};

/**
 * Warm exactly these numeric signers (one-based ids). BIP-39's password
 * derivation is identical for all of them, so its root is derived at most
 * once per call and never retained across lock. Signers already in this
 * vault's cache (an earlier call, or recovery's other Runtime envelopes)
 * derive nothing. Returns their addresses in the given order.
 */
export function prewarmNumericSigners(seed: Uint8Array | string, signerIds: readonly string[]): string[] {
  let root: HDNodeWallet | undefined;
  return signerIds.map(signerId => {
    const index = parseSignerIndex(signerId);
    if (index === null) throw new Error(`SIGNER_CACHE_PREWARM_ID_NOT_NUMERIC:${signerId}`);
    return getOrDeriveNumericSigner(seed, signerId, () => {
      root ??= HDNodeWallet.fromPhrase(resolveMnemonic(seed), undefined, 'm');
      return deriveBip39Key(seed, index, root);
    }).address;
  });
}

export function prewarmSignerKeyCache(seed: Uint8Array | string, count = 20): string[] {
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new Error(`SIGNER_CACHE_PREWARM_COUNT_INVALID:${String(count)}`);
  }
  return prewarmNumericSigners(seed, Array.from({ length: count }, (_unused, index) => String(index + 1)));
}

export function prewarmSignerLabels(seed: Uint8Array | string, signerLabels: readonly string[]): string[] {
  const warmed: string[] = [];
  const seen = new Set<string>();
  for (const rawLabel of signerLabels) {
    const signerLabel = String(rawLabel || '').trim();
    if (!signerLabel || seen.has(signerLabel)) continue;
    seen.add(signerLabel);
    const privateKey = deriveSignerKeySync(seed, signerLabel);
    try {
      const address = privateKeyToAddress(privateKey).toLowerCase();
      registerSignerKey(seed, address, privateKey);
      warmed.push(address);
    } finally {
      privateKey.fill(0);
    }
  }
  return warmed;
}

const equalBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const assertSignerKeyMatchesId = (signerId: string, privateKey: Uint8Array, context: string): void => {
  if (!isHexAddress(signerId)) return;
  const expectedAddress = signerId.toLowerCase();
  const derivedAddress = privateKeyToAddress(privateKey);
  if (derivedAddress !== expectedAddress) {
    throw new Error(`SIGNER_KEY_MISMATCH: ${context} signerId=${expectedAddress} derived=${derivedAddress}`);
  }
};

const getOrDeriveNumericSigner = (
  seed: Uint8Array | string,
  signerId: string,
  derivePrivateKey = () => deriveSignerKeySync(seed, signerId),
): NumericSignerKey => {
  const key = signerId.toLowerCase();
  const store = ensureSignerKeyStore(seed);
  const cached = store.numericKeys.get(key);
  if (cached) return cached;
  const privateKey = derivePrivateKey();
  const address = privateKeyToAddress(privateKey);
  const publicKey = secp256k1.getPublicKey(privateKey);
  const derived = { privateKey, publicKey, address };
  store.numericKeys.set(key, derived);
  registerSignerKey(seed, address, privateKey);
  return derived;
};

const cacheNumericSigner = (seed: Uint8Array | string, signerId: string): Uint8Array =>
  getOrDeriveNumericSigner(seed, signerId).privateKey;

const getOrDeriveKey = (envSeed: Uint8Array | string, signerId: string): Uint8Array => {
  const canonicalSignerId = signerId.toLowerCase();
  const signerIndex = parseSignerIndex(canonicalSignerId);
  if (signerIndex !== null) {
    if (envSeed === undefined || envSeed === null) {
      throw new Error(
        `CRYPTO_DETERMINISM_VIOLATION: getOrDeriveKey called without env.runtimeSeed for signer ${canonicalSignerId}`,
      );
    }
    return cacheNumericSigner(envSeed, canonicalSignerId);
  }

  const store = getSignerKeyStore(envSeed);
  const cached = store?.privateKeys.get(signerId) || store?.privateKeys.get(canonicalSignerId);
  // Registration proved the key<->address binding; cache hits do not re-derive
  // the public point (that cost one keccak per lookup on every sign/verify).
  if (cached) return cached;

  if (envSeed === undefined || envSeed === null) {
    throw new Error(
      `CRYPTO_DETERMINISM_VIOLATION: getOrDeriveKey called without env.runtimeSeed for signer ${canonicalSignerId}`,
    );
  }

  if (isHexAddress(canonicalSignerId)) {
    throw new Error(
      `MISSING_SIGNER_KEY: no registered private key for signer ${canonicalSignerId}. ` +
        `Prewarm local signer EOAs from env.runtimeSeed before signing.`,
    );
  }

  throw new Error(`UNSUPPORTED_SIGNER_ID: "${signerId}" is not numeric and implicit derivation is disabled.`);
};

/**
 * Get cached signer private key (no derivation, cache-only)
 * Used by components like BrowserVM that don't have env access
 */
export function getCachedSignerPrivateKey(scope: SignerKeyScope, signerId: string): Uint8Array | null {
  const key = signerId.toLowerCase();
  if (parseSignerIndex(key) !== null) {
    throw new Error(`NUMERIC_SIGNER_CACHE_LOOKUP_FORBIDDEN: signerId=${key}`);
  }
  const cached = getSignerKeyStore(scope)?.privateKeys.get(key) || null;
  // Binding proven at registration; no per-lookup re-derivation.
  return cached;
}

/**
 * Resolve a key owned by this exact runtime. Numeric aliases are derived from
 * the caller's seed and can never select process-global state from another
 * RuntimeReplica. Address-shaped signer ids remain explicit cache entries and return null
 * when this process does not own their private key.
 */
export function getLocalSignerPrivateKey(env: SignerKeyEnv, signerId: string): Uint8Array | null {
  const key = signerId.toLowerCase();
  if (parseSignerIndex(key) !== null) {
    if (env?.runtimeSeed === undefined || env.runtimeSeed === null) {
      throw new Error(`CRYPTO_DETERMINISM_VIOLATION: numeric signer ${key} requires env.runtimeSeed`);
    }
    return getOrDeriveKey(env.runtimeSeed, key);
  }
  if (isHexAddress(key)) return getExactRegisteredSignerPrivateKey(env, key);
  throw new Error(`UNSUPPORTED_SIGNER_ID: "${signerId}" is not numeric or an EOA address.`);
}

const getExactRegisteredSignerPrivateKey = (scope: SignerKeyScope, signerId: string): Uint8Array | null => {
  const key = signerId.toLowerCase();
  // Binding proven at registration; no per-lookup re-derivation.
  return getSignerKeyStore(scope)?.privateKeys.get(key) || null;
};

const getExactRegisteredSignerPublicKey = (scope: SignerKeyScope, signerId: string): Uint8Array | null => {
  const key = signerId.toLowerCase();
  const store = getSignerKeyStore(scope);
  const cachedPrivateKey = store?.privateKeys.get(key);
  if (store && cachedPrivateKey) {
    const cachedPublicKey = store.publicKeys.get(key);
    if (cachedPublicKey) return cachedPublicKey;
    const publicKey = secp256k1.getPublicKey(cachedPrivateKey);
    store.publicKeys.set(key, publicKey);
    return publicKey;
  }
  return null;
};

const getExactRegisteredSignerAddress = (scope: SignerKeyScope, signerId: string): string | null => {
  const key = signerId.toLowerCase();
  const store = getSignerKeyStore(scope);
  const cachedPrivateKey = store?.privateKeys.get(key);
  if (!store || !cachedPrivateKey) return null;
  const cachedAddress = store.addresses.get(key);
  if (cachedAddress) return cachedAddress;
  const address = privateKeyToAddress(cachedPrivateKey);
  store.addresses.set(key, address);
  return address;
};

export function getSignerPrivateKeyIfAvailable(env: SignerKeyEnv, signerId: string): Uint8Array | null {
  const key = signerId.toLowerCase();
  if (parseSignerIndex(key) !== null) {
    if (env?.runtimeSeed === undefined || env?.runtimeSeed === null) {
      throw new Error(
        `CRYPTO_DETERMINISM_VIOLATION: getSignerPrivateKey called without env.runtimeSeed for signer ${key}`,
      );
    }
    return getOrDeriveKey(env.runtimeSeed, key);
  }
  const exactRegistered = getExactRegisteredSignerPrivateKey(env, key);
  if (exactRegistered) return exactRegistered;
  if (isHexAddress(key)) return null;
  throw new Error(`UNSUPPORTED_SIGNER_ID: "${signerId}" is not numeric or a registered EOA address.`);
}

/** Canonical EOA inventory owned by one Runtime; never exposes key bytes. */
export function getRegisteredLocalSignerIds(scope: SignerKeyScope): string[] {
  const privateKeys = getSignerKeyStore(scope)?.privateKeys;
  if (!privateKeys) return [];
  return [...privateKeys.keys()].filter(isHexAddress).sort();
}

// Export for core/hanko/signing.ts
export function getSignerPrivateKey(env: SignerKeyEnv, signerId: string): Uint8Array {
  const privateKey = getSignerPrivateKeyIfAvailable(env, signerId);
  if (privateKey) return privateKey;
  const key = signerId.toLowerCase();
  const registeredCount = getSignerKeyStore(env)?.privateKeys.size ?? 0;
  throw new Error(
    `MISSING_SIGNER_KEY: no registered private key for signer ${key}. ` +
      `This runtime must prewarm its local signer EOAs on env creation. ` +
      `registeredCount=${registeredCount}`,
  );
}

export function getSignerPublicKey(env: SignerKeyEnv, signerId: string): Uint8Array | null {
  const key = signerId.toLowerCase();
  if (parseSignerIndex(key) !== null) {
    if (env?.runtimeSeed === undefined || env?.runtimeSeed === null) {
      return null;
    }
    return getOrDeriveNumericSigner(env.runtimeSeed, key).publicKey;
  }
  const store = getSignerKeyStore(env);
  const exactRegistered = getExactRegisteredSignerPublicKey(env, key);
  if (exactRegistered) return exactRegistered;
  const cached = store?.publicKeys.get(key);
  if (cached) return cached;

  return null;
}

export function deriveSignerAddressSync(seed: Uint8Array | string, signerId: string): string {
  const privateKey = deriveSignerKeySync(seed, signerId);
  return privateKeyToAddress(privateKey);
}

export function getSignerAddress(env: SignerKeyEnv, signerId: string): string | null {
  const key = signerId.toLowerCase();
  if (parseSignerIndex(key) !== null) {
    if (env?.runtimeSeed === undefined || env?.runtimeSeed === null) {
      return null;
    }
    return getOrDeriveNumericSigner(env.runtimeSeed, key).address;
  }
  const exactRegistered = getExactRegisteredSignerAddress(env, key);
  if (exactRegistered) return exactRegistered;
  return isHexAddress(key) ? key : null;
}

/**
 * Register signer keys (called when BrainVault unlocked)
 */
export function registerSignerKey(scope: SignerKeyScope, signerId: string, privateKey: Uint8Array): void {
  const key = signerId.toLowerCase();
  if (parseSignerIndex(key) !== null) {
    throw new Error(`NUMERIC_SIGNER_REGISTRATION_FORBIDDEN: signerId=${key}`);
  }
  if (!isHexAddress(key)) {
    throw new Error(`SIGNER_ID_NOT_EOA: signerId=${key}`);
  }
  assertSignerKeyMatchesId(key, privateKey, 'registerSignerKey');
  const store = ensureSignerKeyStore(scope);
  const existing = store.privateKeys.get(key);
  if (existing) {
    if (!equalBytes(existing, privateKey)) {
      const currentAddress = privateKeyToAddress(existing);
      const nextAddress = privateKeyToAddress(privateKey);
      throw new Error(`SIGNER_KEY_CONFLICT: signerId=${key} current=${currentAddress} next=${nextAddress}`);
    }
    if (!store.publicKeys.has(key)) store.publicKeys.set(key, secp256k1.getPublicKey(existing));
    if (!store.addresses.has(key)) store.addresses.set(key, privateKeyToAddress(existing));
    return;
  }
  store.privateKeys.set(key, new Uint8Array(privateKey));
  store.publicKeys.set(key, secp256k1.getPublicKey(privateKey));
  store.addresses.set(key, privateKeyToAddress(privateKey));
}

/**
 * Clear all registered keys and zero owned private key buffers.
 */
export function clearSignerKeys(scope: SignerKeyScope): void {
  const key = optionalScopeKey(scope);
  if (key) {
    const store = signerKeyStores.get(key);
    if (store) {
      for (const secret of store.privateKeys.values()) secret.fill(0);
      for (const derived of store.numericKeys.values()) derived.privateKey.fill(0);
      store.privateKeys.clear();
      store.publicKeys.clear();
      store.addresses.clear();
      store.numericKeys.clear();
      signerKeyStores.delete(key);
    }
    scopeKeyMemo.deleteWhere(entry => entry.key === key);
  }
  if (typeof scope === 'object' && scope !== null) {
    scopeKeyMemo.delete(scope);
  }
}

/**
 * Sign account frame using secp256k1
 * Returns: 65-byte signature (r + s + recovery)
 */
export function signAccountFrame(env: SignerKeyEnv, signerId: string, frameHash: string): string {
  if (env?.runtimeSeed === undefined || env?.runtimeSeed === null) {
    throw new Error(
      `CRYPTO_DETERMINISM_VIOLATION: signAccountFrame called without env.runtimeSeed for signer ${signerId}`,
    );
  }

  // CRITICAL: Sign raw hash - NO double hashing
  // On-chain _recoverSigner expects ecrecover(hash, sig) where hash is the raw 32-byte message
  // frameHash is already keccak256 output, sign it directly
  return signDigest(env, signerId, frameHash);
}

export function signDigest(scope: SignerKeyScope, signerId: string, digestHex: string): string {
  const seed = seedFromScope(scope);
  if (seed === null) {
    throw new Error(`CRYPTO_DETERMINISM_VIOLATION: signDigest called without runtimeSeed for signer ${signerId}`);
  }
  const privateKey = getOrDeriveKey(seed, signerId);
  const messageBytes = Buffer.from(digestHex.replace('0x', ''), 'hex');
  const { signature, recovery } = signDigestBytesWithPrivateKey(privateKey, messageBytes);
  const sigHex = Buffer.from(signature).toString('hex') + recovery.toString(16).padStart(2, '0');
  return `0x${sigHex}`;
}

/**
 * Sign many digests with one signer on the crypto worker pool. Same RFC 6979
 * deterministic secp256k1 operation as signDigest, so the bytes are identical;
 * returns null when no pool is available (caller signs synchronously).
 */
export async function signDigestsBatch(
  scope: SignerKeyScope,
  signerId: string,
  digestsHex: readonly string[],
): Promise<string[] | null> {
  const seed = seedFromScope(scope);
  if (seed === null) {
    throw new Error(`CRYPTO_DETERMINISM_VIOLATION: signDigestsBatch called without runtimeSeed for signer ${signerId}`);
  }
  if (digestsHex.length === 0 || !cryptoSignPoolEnabled()) return null;
  const privateKey = getOrDeriveKey(seed, signerId);
  const digests = new Uint8Array(digestsHex.length * 32);
  digestsHex.forEach((digestHex, index) => {
    const bytes = Buffer.from(digestHex.replace('0x', ''), 'hex');
    if (bytes.length !== 32) throw new Error(`SIGN_DIGEST_INVALID_LENGTH:${bytes.length}`);
    digests.set(bytes, index * 32);
  });
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const signatures = await signDigestsBatchOnPool(privateKey, digests);
  if (!signatures) return null;
  countOpWithSite(
    'ecdsa.sign.pool',
    digestsHex.length,
    3,
    OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0,
  );
  return digestsHex.map((_, index) => {
    const signature = signatures.subarray(index * ECDSA_SIGNATURE_BYTES, (index + 1) * ECDSA_SIGNATURE_BYTES);
    const recovery = signature[64];
    if (recovery === undefined) throw haltRuntimeFailure('SIGN_POOL_SIGNATURE_TRUNCATED');
    return `0x${Buffer.from(signature.subarray(0, 64)).toString('hex')}${recovery.toString(16).padStart(2, '0')}`;
  });
}

export function signDigestBytesWithPrivateKey(
  privateKey: Uint8Array,
  messageBytes: Uint8Array,
): { signature: Uint8Array; recovery: number } {
  if (messageBytes.length !== 32) {
    throw new Error(`SIGN_DIGEST_INVALID_LENGTH:${messageBytes.length}`);
  }
  installHmacSync();
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const native = getNativeSecp256k1();
  if (native) {
    // Same raw secp256k1 ECDSA operation as noble, only through the native
    // backend available in Bun/Node. Browser builds keep the audited noble
    // portable implementation below; Hanko bytes and on-chain ecrecover compatibility do not
    // change.
    const { signature, recid } = native.ecdsaSign(messageBytes, privateKey);
    countOpWithSite('ecdsa.sign', 0, 3, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0);
    return { signature: new Uint8Array(signature), recovery: recid };
  }
  // The input is already the protocol digest. Noble 3 defaults to SHA-256
  // prehashing, which would silently sign a different authority commitment.
  const recovered = secp256k1.sign(messageBytes, privateKey, {
    format: 'recovered',
    prehash: false,
    lowS: true,
    extraEntropy: false,
  });
  const recovery = recovered[0];
  if (recovery === undefined) throw new Error('SIGN_DIGEST_RECOVERY_MISSING');
  const signature = recovered.slice(1);
  countOpWithSite('ecdsa.sign', 0, 3, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0);
  return { signature, recovery };
}

export function recoverAddressFromDigestSignature(
  messageBytes: Uint8Array,
  signature: Uint8Array,
  recovery: number,
): string | null {
  if (messageBytes.length !== 32 || signature.length !== 64) return null;
  if (recovery !== 0 && recovery !== 1) return null;
  // An unavailable server backend is an installation failure, outside the
  // malformed-signature reject catch. Only browsers select the portable curve.
  const native = getNativeSecp256k1();
  try {
    const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const publicKey = native
      ? native.ecdsaRecover(signature, recovery, messageBytes, false)
      : secp256k1.Point.fromBytes(
          secp256k1.recoverPublicKey(concatBytes(Uint8Array.of(recovery), signature), messageBytes, { prehash: false }),
        ).toBytes(false);
    countOpWithSite('ecdsa.recover', 0, 2, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0);
    return `0x${keccak256(publicKey.slice(1)).slice(-40)}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * `ethers.recoverAddress(digest, signature)` for a 65-byte digest signature
 * (v = 0/1 or 27/28) on the native secp256k1 backend (~7x faster than the
 * portable curve). Returns lowercase, or null exactly where ethers throws
 * (malformed hex, non-canonical high-bit s, invalid r/s, unrecoverable).
 */
export function recoverDigestSignerAddress(digestHex: string, signatureHex: string): string | null {
  if (!/^0x[0-9a-f]{64}$/i.test(digestHex) || !/^0x(?:[0-9a-f]{128}|[0-9a-f]{130})$/i.test(signatureHex)) {
    return null;
  }
  const bytes = Buffer.from(signatureHex.slice(2), 'hex');
  const sHighByte = bytes[32];
  if (sHighByte === undefined) return null;
  let recovery: number;
  if (bytes.length === 64) {
    // EIP-2098 compact form: yParity lives in the top bit of s.
    recovery = sHighByte >> 7;
    bytes[32] = sHighByte & 0x7f;
  } else {
    const vByte = bytes[64];
    if (vByte === undefined) return null;
    recovery = vByte === 27 || vByte === 28 ? vByte - 27 : vByte;
    if (recovery !== 0 && recovery !== 1) return null;
    if ((sHighByte & 0x80) !== 0) return null;
  }
  const compact = bytes.subarray(0, 64);
  try {
    // EIP-2 low-S enforcement: the high-bit mask alone admits s in (n/2, 2^255 - 1].
    if (secp256k1.Signature.fromBytes(compact, 'compact').hasHighS()) return null;
  } catch {
    return null;
  }
  return recoverAddressFromDigestSignature(Buffer.from(digestHex.slice(2), 'hex'), compact, recovery);
}

type CanonicalDigestSignature = {
  compact: Uint8Array;
  digest: Uint8Array;
  recovery: 0 | 1;
};

/** Canonical 65-byte compact signature: recovery byte 0/1, non-zero scalars,
 * low-s. Enforced at every wire boundary (command codec) exactly like the Rust
 * command codec, so both engines reject the same bytes before any state. */
export const isCanonicalCompactSignatureHex = (signatureHex: string): boolean => {
  if (!/^0x[0-9a-f]{130}$/i.test(signatureHex)) return false;
  const bytes = Buffer.from(signatureHex.slice(2), 'hex');
  const recovery = bytes[64];
  if (recovery !== 0 && recovery !== 1) return false;
  try {
    const parsed = secp256k1.Signature.fromBytes(bytes.slice(0, 64), 'compact');
    if (parsed.r === 0n || parsed.s === 0n || parsed.hasHighS()) return false;
  } catch {
    return false;
  }
  return true;
};

const parseCanonicalDigestSignature = (digestHex: string, signatureHex: string): CanonicalDigestSignature | null => {
  if (!/^0x[0-9a-f]{64}$/i.test(digestHex) || !isCanonicalCompactSignatureHex(signatureHex)) {
    return null;
  }
  const bytes = Buffer.from(signatureHex.slice(2), 'hex');
  return {
    compact: bytes.slice(0, 64),
    digest: Buffer.from(digestHex.slice(2), 'hex'),
    recovery: bytes[64] as 0 | 1,
  };
};

const addressFromPublicKey = (publicKey: Uint8Array): string | null => {
  try {
    const uncompressed = secp256k1.Point.fromBytes(publicKey).toBytes(false);
    return `0x${keccak256(uncompressed.slice(1)).slice(-40)}`.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Verify account signature using secp256k1
 */
export function verifyAccountSignature(
  env: SignerKeyEnv,
  signerId: string,
  frameHash: string,
  signature: string,
): boolean {
  const key = signerId.toLowerCase();
  const quiet = env?.quietRuntimeLogs === true;
  const parsed = parseCanonicalDigestSignature(frameHash, signature);
  if (!parsed) return false;
  const publicKey = getSignerPublicKey(env, key);
  if (!publicKey) {
    // Canonical address-authority path for replay/recovery: recover from the signature.
    // This removes runtime dependence on gossip key registration for account frame verification.
    if (/^0x[a-f0-9]{40}$/i.test(key)) {
      const recovered = recoverAddressFromDigestSignature(parsed.digest, parsed.compact, parsed.recovery);
      if (recovered === key) {
        return true;
      }
    }

    if (!quiet) console.warn(`⚠️ Cannot verify - no public key for signerId=${key.slice(-4)}`);
    if (!quiet) {
      const store = getSignerKeyStore(env);
      console.warn(
        `⚠️ Available keys:`,
        Array.from(store?.publicKeys.keys() ?? []).map(k => k.slice(-4)),
      );
    }
    return false;
  }

  try {
    // Recover binds the canonical recovery byte to this digest. Verify against
    // the stored key would ignore v and accept either 0/1. Address equality
    // then binds the recovered signer to the registered public key — one EC
    // recover, not recover-plus-verify.
    const recovered = recoverAddressFromDigestSignature(parsed.digest, parsed.compact, parsed.recovery);
    const expectedAddress = addressFromPublicKey(publicKey);
    if (!recovered || !expectedAddress || recovered !== expectedAddress) return false;
    if (/^0x[a-f0-9]{40}$/i.test(key) && expectedAddress !== key) return false;
    return true;
  } catch (error) {
    console.error(`❌ Signature verification error for ${signerId.slice(-4)}:`, error);
    return false;
  }
}
