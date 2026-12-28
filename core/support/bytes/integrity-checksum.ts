import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from './hex-bytes';

export const INTEGRITY_DIGEST_ALGORITHM_ID = 'sha256' as const;

type NativeHasherStatic = {
  new (algorithm: string): { update(data: Uint8Array): unknown; digest(): Uint8Array };
  hash(algorithm: string, data: Uint8Array, encoding: 'hex'): string;
  hash(algorithm: string, data: Uint8Array): Uint8Array;
};

const isNativeHasherStatic = (value: unknown): value is NativeHasherStatic =>
  typeof value === 'function' && typeof Reflect.get(value, 'hash') === 'function';

const nativeHasher = ((): NativeHasherStatic | undefined => {
  const bunRuntime: unknown = Reflect.get(globalThis, 'Bun');
  if (!bunRuntime || typeof bunRuntime !== 'object') return undefined;
  const constructor: unknown = Reflect.get(bunRuntime, 'CryptoHasher');
  return isNativeHasherStatic(constructor) ? constructor : undefined;
})();

/** Incremental form for framed streams such as the ordered WAL outbox. */
export const createIntegrityHasher = () =>
  nativeHasher ? new nativeHasher(INTEGRITY_DIGEST_ALGORITHM_ID) : sha256.create();

export const computeIntegrityBytes = (bytes: Uint8Array): Uint8Array =>
  nativeHasher ? nativeHasher.hash(INTEGRITY_DIGEST_ALGORITHM_ID, bytes) : sha256(bytes);

// One native call straight to hex: this digest seals every Merkle node of the
// Entity/Account state roots, millions of times per hub load window.
export const computeIntegrityDigest = (bytes: Uint8Array): string =>
  nativeHasher
    ? `0x${nativeHasher.hash(INTEGRITY_DIGEST_ALGORITHM_ID, bytes, 'hex')}`
    : bytesToHex(sha256(bytes));
