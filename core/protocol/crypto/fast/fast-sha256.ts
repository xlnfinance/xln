/**
 * SHA-256 / HMAC-SHA256 backend selection (same scheme as fast-keccak):
 * start on the JS implementation, switch to the WASM one once instantiated.
 * Digests are identical on both backends.
 */
import { haltRuntimeFailure } from '../../errors/failure-taxonomy';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesEqual } from '../../../support/bytes/hex-bytes';

type WasmHasher = {
  init(): unknown;
  update(data: Uint8Array): unknown;
  digest(outputType: 'binary'): Uint8Array;
};

let wasmSha256: WasmHasher | null = null;
const BLOCK = 64;

const probeKey = new TextEncoder().encode('xln-fast-sha256-probe-key');
const probeData = new TextEncoder().encode('xln-fast-sha256-probe');
/** Never trust a fast backend before it repeats noble's digest of a fixed probe. */
const matchesReference = (digest: Uint8Array): boolean => bytesEqual(digest, hmac(sha256, probeKey, probeData));

const wasmDigest = (hasher: WasmHasher, ...parts: Uint8Array[]): Uint8Array => {
  hasher.init();
  for (const part of parts) hasher.update(part);
  return hasher.digest('binary');
};

type NativeHmac = { update(data: Uint8Array): NativeHmac; digest(): Uint8Array };
type NativeHmacConstructor = new (algorithm: string, key: Uint8Array) => NativeHmac;
// Bun's CryptoHasher with a key is HMAC (BoringSSL): ~10x faster than the WASM
// path at every size. Browsers fall through to WASM, then noble.
const nativeHmac = ((): NativeHmacConstructor | undefined => {
  const bunRuntime: unknown = Reflect.get(globalThis, 'Bun');
  const constructor: unknown = bunRuntime && typeof bunRuntime === 'object' ? Reflect.get(bunRuntime, 'CryptoHasher') : undefined;
  if (typeof constructor !== 'function') return undefined;
  const candidate = constructor as NativeHmacConstructor;
  if (!matchesReference(new Uint8Array(new candidate('sha256', probeKey).update(probeData).digest()))) {
    throw haltRuntimeFailure('FAST_SHA256_NATIVE_HMAC_MISMATCH');
  }
  return candidate;
})();

/** HMAC-SHA256(key, data) as raw bytes. */
export const hmacSha256 = (key: Uint8Array, data: Uint8Array): Uint8Array => {
  if (nativeHmac) return new Uint8Array(new nativeHmac('sha256', key).update(data).digest());
  const hasher = wasmSha256;
  if (!hasher) return hmac(sha256, key, data);
  const blockKey = new Uint8Array(BLOCK);
  blockKey.set(key.length > BLOCK ? wasmDigest(hasher, key) : key);
  const inner = new Uint8Array(BLOCK);
  const outer = new Uint8Array(BLOCK);
  for (let index = 0; index < BLOCK; index += 1) {
    const byte = blockKey[index] ?? 0;
    inner[index] = byte ^ 0x36;
    outer[index] = byte ^ 0x5c;
  }
  return wasmDigest(hasher, outer, wasmDigest(hasher, inner, data));
};

const installWasmSha256 = async (): Promise<void> => {
  try {
    const { createSHA256 } = await import('hash-wasm');
    wasmSha256 = await createSHA256();
    if (!matchesReference(hmacSha256(probeKey, probeData))) wasmSha256 = null;
  } catch {
    wasmSha256 = null;
  }
};

if (!nativeHmac) void installWasmSha256();
