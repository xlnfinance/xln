/**
 * Post-quantum cryptography primitives for XLN:
 * - FIPS 204 ML-DSA-65 (via @noble/post-quantum/ml-dsa.js)
 * - FIPS 203 ML-KEM-768 hybrid with X25519 + HKDF-SHA256
 * - Pure-hash XMSS-Keccak256 (w = 16, 67 chains, height 4..8) matching
 *   jurisdictions/solidity/custody/PostQuantumGuardian1271.sol byte-for-byte.
 *
 * All PQ seeds derive deterministically from a 32-byte rootKey using
 * BrainVault's `derivePqSeed` and domain-separated BLAKE3 contexts.
 */

import { x25519 } from '@noble/curves/ed25519.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { AbiCoder, getAddress, keccak256 } from 'ethers';
import { bytesEqual } from '../../support/bytes/hex-bytes';
import { clampX25519Scalar } from './fast/fast-x25519';
import { derivePqSeed } from '../../../brainvault/src/core/index.ts';

export const XMSS_MODE_BYTE = 0x01;
const XMSS_WOTS_LEN = 67;
const XMSS_WOTS_MAX_STEP = 15;
const XMSS_CHECKSUM_MAX = 64 * XMSS_WOTS_MAX_STEP; // 960
const XMSS_MIN_HEIGHT = 4;
const XMSS_MAX_HEIGHT = 8;
const XMSS_DEFAULT_HEIGHT = 6;
const XMSS_SIG_HEADER_BYTES = 5;
const XMSS_WOTS_SIG_BYTES = XMSS_WOTS_LEN * 32; // 2144
const XMSS_PROOF_OFFSET = XMSS_SIG_HEADER_BYTES + XMSS_WOTS_SIG_BYTES; // 2149

const HYBRID_KEM_INFO = new TextEncoder().encode('xln-hybrid-x25519-mlkem768-v1');
const WALLET_PQ_ROOT_CONTEXT = new TextEncoder().encode('xln/pq/wallet-root/v1.0');
const PQ_GUARDIAN_ERC1271_TYPEHASH = keccak256(new TextEncoder().encode('XLN_PQ_GUARDIAN_ERC1271'));
const PQ_GUARDIAN_ABI_CODER = AbiCoder.defaultAbiCoder();

export type PqKeyDomain = Readonly<{
  chainId?: bigint | number;
  guardianAddress?: string;
}>;

type MlDsa65KeyPair = Readonly<{
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHash: `0x${string}`;
  fingerprint: string;
}>;

export type HybridKemPublicKey = Readonly<{
  x25519PublicKey: Uint8Array;
  mlKemPublicKey: Uint8Array;
}>;

export type HybridKemSecretKey = Readonly<{
  x25519PrivateKey: Uint8Array;
  mlKemSecretKey: Uint8Array;
}>;

export type HybridKemCiphertext = Readonly<{
  x25519EphemeralPublicKey: Uint8Array;
  mlKemCipherText: Uint8Array;
}>;

type HybridKemKeyPair = Readonly<{
  publicKey: HybridKemPublicKey;
  secretKey: HybridKemSecretKey;
}>;

export type XmssKeySet = Readonly<{
  height: number;
  leafCount: number;
  secretSeed: Uint8Array;
  pubSeed: Uint8Array;
  root: Uint8Array;
  rootHex: `0x${string}`;
  pubSeedHex: `0x${string}`;
  levels: readonly (readonly Uint8Array[])[];
}>;

type GuardianInitArgs = Readonly<{
  initialEpoch: number;
  initialXmssRoot: `0x${string}`;
  initialPubSeed: `0x${string}`;
  initialXmssHeight: number;
  initialMlDsa65PublicKeyHash: `0x${string}`;
  initialEip8051Precompile: `0x${string}`;
}>;

export type WalletPqIdentity = Readonly<{
  account: number;
  epoch: number;
  mlDsa65: MlDsa65KeyPair;
  hybridKem: HybridKemKeyPair;
  xmss: XmssKeySet;
  guardianInitArgs: GuardianInitArgs;
}>;

function toHex0x(bytes: Uint8Array): `0x${string}` {
  return `0x${bytesToHex(bytes)}`;
}

function normalizeDigest32(digest: Uint8Array | string): Uint8Array {
  const bytes = typeof digest === 'string'
    ? hexToBytes(digest.startsWith('0x') ? digest.slice(2) : digest)
    : digest;
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    throw new Error(`PQ_DIGEST_LENGTH_INVALID:${bytes instanceof Uint8Array ? bytes.length : 'not-bytes'}`);
  }
  return bytes;
}

function assertRootKey(rootKey: Uint8Array): void {
  if (!(rootKey instanceof Uint8Array) || rootKey.length !== 32) {
    throw new Error(`PQ_ROOT_KEY_LENGTH_INVALID:${rootKey instanceof Uint8Array ? rootKey.length : 'not-bytes'}`);
  }
}

function assertUint32(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`PQ_${label}_INVALID:${String(value)}`);
  }
}

function assertXmssHeight(height: number): void {
  if (!Number.isSafeInteger(height) || height < XMSS_MIN_HEIGHT || height > XMSS_MAX_HEIGHT) {
    throw new Error(`PQ_XMSS_HEIGHT_INVALID:${String(height)}`);
  }
}

function buildDomainMaterial(rootKey: Uint8Array, account: number, epoch: number): Uint8Array {
  const material = new Uint8Array(40);
  material.set(rootKey, 0);
  const view = new DataView(material.buffer);
  view.setUint32(32, account, false);
  view.setUint32(36, epoch, false);
  return material;
}

function normalizeChainId(chainId: bigint | number): bigint {
  if (typeof chainId === 'number' && !Number.isSafeInteger(chainId)) {
    throw new Error(`PQ_CHAIN_ID_INVALID:${String(chainId)}`);
  }
  const chain = BigInt(chainId);
  if (chain <= 0n) throw new Error(`PQ_CHAIN_ID_INVALID:${chain.toString()}`);
  return chain;
}

function buildDomainSuffix(domain?: PqKeyDomain): string {
  let suffix = '';
  if (domain?.chainId !== undefined) suffix += `|chain=${normalizeChainId(domain.chainId).toString()}`;
  if (domain?.guardianAddress !== undefined) suffix += `|guardian=${getAddress(domain.guardianAddress).toLowerCase()}`;
  return suffix;
}

/**
 * Domain-separated ERC-1271 signing digest matching PostQuantumGuardian1271:
 * keccak256(abi.encode(keccak256("XLN_PQ_GUARDIAN_ERC1271"), uint256(chainId), address(guardianAddress), uint32(epoch), bytes32(appHash)))
 */
export function computePqGuardianErc1271Digest(
  chainId: bigint | number,
  guardianAddress: string,
  epoch: number,
  appHash: string,
): Uint8Array {
  const chain = normalizeChainId(chainId);
  assertUint32(epoch, 'EPOCH');
  const normalizedGuardian = getAddress(guardianAddress);
  const normalizedAppHash = normalizeDigest32(appHash);
  const encoded = PQ_GUARDIAN_ABI_CODER.encode(
    ['bytes32', 'uint256', 'address', 'uint32', 'bytes32'],
    [PQ_GUARDIAN_ERC1271_TYPEHASH, chain, normalizedGuardian, epoch, toHex0x(normalizedAppHash)],
  );
  return hexToBytes(keccak256(encoded).slice(2));
}

/**
 * Strictly monotonic allocator for single-use XMSS-Keccak256 leaves.
 * Persist `getNextLeaf()` after every allocation and restore via `startLeaf`;
 * reusing or exhausting a leaf throws loudly.
 */
export class XmssLeafAllocator {
  private nextLeaf: number;
  readonly leafCount: number;

  constructor(leafCount: number, startLeaf: number = 0) {
    if (!Number.isSafeInteger(leafCount) || leafCount <= 0) {
      throw new Error(`PQ_XMSS_LEAF_COUNT_INVALID:${String(leafCount)}`);
    }
    if (!Number.isSafeInteger(startLeaf) || startLeaf < 0 || startLeaf > leafCount) {
      throw new Error(`PQ_XMSS_START_LEAF_INVALID:${String(startLeaf)}`);
    }
    this.leafCount = leafCount;
    this.nextLeaf = startLeaf;
  }

  getNextLeaf(): number {
    return this.nextLeaf;
  }

  allocate(): number {
    if (this.nextLeaf >= this.leafCount) {
      throw new Error(`PQ_XMSS_LEAVES_EXHAUSTED:${this.nextLeaf}/${this.leafCount}`);
    }
    const leaf = this.nextLeaf;
    this.nextLeaf += 1;
    return leaf;
  }

  claim(leafIndex: number): number {
    if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= this.leafCount) {
      throw new Error(`PQ_XMSS_LEAF_OUT_OF_RANGE:${String(leafIndex)}`);
    }
    if (leafIndex < this.nextLeaf) {
      throw new Error(`PQ_XMSS_LEAF_REUSED:${leafIndex}<${this.nextLeaf}`);
    }
    this.nextLeaf = leafIndex + 1;
    return leafIndex;
  }
}

/**
 * Derive a deterministic 32-byte PQ root key from an unlocked wallet session seed string.
 * Callers holding a raw BrainVault 32-byte V1 `root` should pass that root directly to
 * `deriveWalletPqIdentity`. Never log or persist the returned bytes.
 */
export function derivePqRootFromWalletSeed(walletSeed: string): Uint8Array {
  if (typeof walletSeed !== 'string' || walletSeed.length === 0) {
    throw new Error('PQ_WALLET_SEED_INVALID');
  }
  const encoded = new TextEncoder().encode(walletSeed);
  try {
    return blake3(encoded, { context: WALLET_PQ_ROOT_CONTEXT, dkLen: 32 });
  } finally {
    encoded.fill(0);
  }
}

function wotsMessageNibbles(digest: Uint8Array): Uint8Array {
  const nibbles = new Uint8Array(XMSS_WOTS_LEN);
  let sum = 0;
  for (let i = 0; i < 32; i += 1) {
    const byte = digest[i] ?? 0;
    const hi = (byte >> 4) & 0x0f;
    const lo = byte & 0x0f;
    nibbles[i * 2] = hi;
    nibbles[i * 2 + 1] = lo;
    sum += hi + lo;
  }
  const checksum = XMSS_CHECKSUM_MAX - sum;
  nibbles[64] = (checksum >> 8) & 0x0f;
  nibbles[65] = (checksum >> 4) & 0x0f;
  nibbles[66] = checksum & 0x0f;
  return nibbles;
}

function wotsSecretNode(secretSeed: Uint8Array, leafIndex: number, chainIndex: number): Uint8Array {
  const buf = new Uint8Array(38);
  buf.set(secretSeed, 0);
  new DataView(buf.buffer).setUint32(32, leafIndex, false);
  buf[36] = chainIndex;
  buf[37] = 0xff;
  return keccak_256(buf);
}

/**
 * Exact match with PostQuantumGuardian1271._computeXmssLeaf:
 * keccak256(pubSeed || uint32BE(leafIndex) || uint8(chainIndex) || uint8(step) || node)
 */
function wotsChain(
  pubSeed: Uint8Array,
  leafIndex: number,
  chainIndex: number,
  startNode: Uint8Array,
  startStep: number,
  steps: number,
  stepBuf: Uint8Array,
): Uint8Array {
  stepBuf.set(pubSeed, 0);
  new DataView(stepBuf.buffer, stepBuf.byteOffset, stepBuf.byteLength).setUint32(32, leafIndex, false);
  stepBuf[36] = chainIndex;
  let node = startNode;
  for (let s = 0; s < steps; s += 1) {
    stepBuf[37] = startStep + s;
    stepBuf.set(node, 38);
    node = keccak_256(stepBuf);
  }
  return node;
}

function xmssLeafHash(pubSeed: Uint8Array, leafIndex: number, leafBuf: Uint8Array): Uint8Array {
  leafBuf[0] = 0x00;
  leafBuf.set(pubSeed, 1);
  new DataView(leafBuf.buffer, leafBuf.byteOffset, leafBuf.byteLength).setUint32(33, leafIndex, false);
  return keccak_256(leafBuf);
}

function xmssParentHash(
  pubSeed: Uint8Array,
  level: number,
  parentIndex: number,
  left: Uint8Array,
  right: Uint8Array,
  nodeBuf: Uint8Array,
): Uint8Array {
  nodeBuf[0] = 0x01;
  nodeBuf.set(pubSeed, 1);
  const view = new DataView(nodeBuf.buffer, nodeBuf.byteOffset, nodeBuf.byteLength);
  view.setUint32(33, level, false);
  view.setUint32(37, parentIndex, false);
  nodeBuf.set(left, 41);
  nodeBuf.set(right, 73);
  return keccak_256(nodeBuf);
}

/** Build one XMSS-Keccak256 epoch key tree from deterministic secretSeed and pubSeed. */
function buildXmssKeySet(
  secretSeed: Uint8Array,
  pubSeed: Uint8Array,
  height: number,
): XmssKeySet {
  const leafCount = 1 << height;
  const stepBuf = new Uint8Array(70);
  const leafBuf = new Uint8Array(2181);
  const nodeBuf = new Uint8Array(105);
  const leafLayer: Uint8Array[] = new Array(leafCount);

  for (let leafIdx = 0; leafIdx < leafCount; leafIdx += 1) {
    for (let chain = 0; chain < XMSS_WOTS_LEN; chain += 1) {
      const sk = wotsSecretNode(secretSeed, leafIdx, chain);
      const pk = wotsChain(pubSeed, leafIdx, chain, sk, 0, XMSS_WOTS_MAX_STEP, stepBuf);
      leafBuf.set(pk, 37 + chain * 32);
    }
    leafLayer[leafIdx] = xmssLeafHash(pubSeed, leafIdx, leafBuf);
  }

  const levels: Uint8Array[][] = [leafLayer];
  for (let level = 0; level < height; level += 1) {
    const prev = requireAt(levels, level, 'LEVEL');
    const next: Uint8Array[] = new Array(prev.length >> 1);
    for (let parentIdx = 0; parentIdx < next.length; parentIdx += 1) {
      next[parentIdx] = xmssParentHash(
        pubSeed,
        level,
        parentIdx,
        requireAt(prev, parentIdx * 2, 'LEFT'),
        requireAt(prev, parentIdx * 2 + 1, 'RIGHT'),
        nodeBuf,
      );
    }
    levels.push(next);
  }

  const root = requireAt(requireAt(levels, height, 'ROOT_LEVEL'), 0, 'ROOT');
  return {
    height,
    leafCount,
    secretSeed,
    pubSeed,
    root,
    rootHex: toHex0x(root),
    pubSeedHex: toHex0x(pubSeed),
    levels,
  };
}

function requireAt<T>(items: readonly T[], index: number, label: string): T {
  const value = items[index];
  if (value === undefined) throw new Error(`PQ_XMSS_MISSING_${label}:${index}`);
  return value;
}

/**
 * Sign a 32-byte digest with one XMSS-Keccak256 leaf (caller must never reuse leafIndex!).
 * Returns the exact ERC-1271 mode 0x01 format: mode, leaf index, 67 chain nodes, Merkle proof.
 */
export function signXmssDigest(xmss: XmssKeySet, leafIndex: number, digest: Uint8Array | string): Uint8Array {
  if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= xmss.leafCount) {
    throw new Error(`PQ_XMSS_LEAF_OUT_OF_RANGE:${String(leafIndex)}`);
  }
  const nibbles = wotsMessageNibbles(normalizeDigest32(digest));
  const out = new Uint8Array(XMSS_PROOF_OFFSET + xmss.height * 32);
  out[0] = XMSS_MODE_BYTE;
  new DataView(out.buffer).setUint32(1, leafIndex, false);
  const stepBuf = new Uint8Array(70);
  for (const [chain, nibble] of nibbles.entries()) {
    const secretNode = wotsSecretNode(xmss.secretSeed, leafIndex, chain);
    out.set(wotsChain(xmss.pubSeed, leafIndex, chain, secretNode, 0, nibble, stepBuf), XMSS_SIG_HEADER_BYTES + chain * 32);
  }
  for (let level = 0; level < xmss.height; level += 1) {
    const sibling = requireAt(requireAt(xmss.levels, level, 'LEVEL'), (leafIndex >> level) ^ 1, 'SIBLING');
    out.set(sibling, XMSS_PROOF_OFFSET + level * 32);
  }
  return out;
}

/** Verify a mode 0x01 XMSS-Keccak256 signature against `(expectedRoot, pubSeed, height)`. */
export function verifyXmssDigest(
  digest: Uint8Array | string,
  signature: Uint8Array,
  expectedRoot: Uint8Array | string,
  pubSeed: Uint8Array | string,
  height: number = XMSS_DEFAULT_HEIGHT,
): boolean {
  try {
    assertXmssHeight(height);
    if (!(signature instanceof Uint8Array) || signature.length !== XMSS_PROOF_OFFSET + height * 32) return false;
    if (signature[0] !== XMSS_MODE_BYTE) return false;
    const leafIndex = new DataView(signature.buffer, signature.byteOffset, signature.byteLength).getUint32(1, false);
    if (leafIndex >= (1 << height)) return false;

    const nibbles = wotsMessageNibbles(normalizeDigest32(digest));
    const rootBytes = normalizeDigest32(expectedRoot);
    const pubSeedBytes = normalizeDigest32(pubSeed);
    const stepBuf = new Uint8Array(70);
    const leafBuf = new Uint8Array(2181);
    const nodeBuf = new Uint8Array(105);

    for (const [chain, nibble] of nibbles.entries()) {
      const start = XMSS_SIG_HEADER_BYTES + chain * 32;
      const sigNode = signature.subarray(start, start + 32);
      const pk = wotsChain(pubSeedBytes, leafIndex, chain, sigNode, nibble, XMSS_WOTS_MAX_STEP - nibble, stepBuf);
      leafBuf.set(pk, 37 + chain * 32);
    }

    let acc = xmssLeafHash(pubSeedBytes, leafIndex, leafBuf);
    let idx = leafIndex;
    for (let level = 0; level < height; level += 1) {
      const start = XMSS_PROOF_OFFSET + level * 32;
      const sibling = signature.subarray(start, start + 32);
      const parentIdx = idx >> 1;
      acc = (idx & 1) === 0
        ? xmssParentHash(pubSeedBytes, level, parentIdx, acc, sibling, nodeBuf)
        : xmssParentHash(pubSeedBytes, level, parentIdx, sibling, acc, nodeBuf);
      idx = parentIdx;
    }
    return bytesEqual(acc, rootBytes);
  } catch {
    return false;
  }
}

/** Sign arbitrary bytes with FIPS 204 ML-DSA-65. */
export function signMlDsa65(message: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return ml_dsa65.sign(message, secretKey);
}

/** Verify a FIPS 204 ML-DSA-65 signature over arbitrary bytes. */
export function verifyMlDsa65(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  try {
    return ml_dsa65.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** Binds both shared secrets to the ciphertext and recipient keys, then wipes them. */
function combineHybridKemSecret(
  x25519Shared: Uint8Array,
  mlKemShared: Uint8Array,
  ciphertext: HybridKemCiphertext,
  recipient: HybridKemPublicKey,
): Uint8Array {
  const secrets = [x25519Shared, mlKemShared];
  try {
    const salt = sha256(concatBytes(
      ciphertext.x25519EphemeralPublicKey, recipient.x25519PublicKey, ciphertext.mlKemCipherText, recipient.mlKemPublicKey,
    ));
    const ikm = concatBytes(x25519Shared, mlKemShared);
    secrets.push(salt, ikm);
    return hkdf(sha256, ikm, salt, HYBRID_KEM_INFO, 32);
  } finally {
    for (const secret of secrets) secret.fill(0);
  }
}

/** Encapsulate a 32-byte hybrid X25519 + ML-KEM-768 shared secret for a recipient. */
export function hybridKemEncapsulate(
  recipientPublicKey: HybridKemPublicKey,
  options?: { ephemeralX25519Seed?: Uint8Array; mlKemMsg?: Uint8Array },
): Readonly<{ ciphertext: HybridKemCiphertext; sharedSecret: Uint8Array }> {
  const rawEphPriv = options?.ephemeralX25519Seed
    ? clampX25519Scalar(options.ephemeralX25519Seed)
    : x25519.utils.randomSecretKey();
  const x25519EphemeralPublicKey = x25519.getPublicKey(rawEphPriv);
  const x25519Shared = x25519.getSharedSecret(rawEphPriv, recipientPublicKey.x25519PublicKey);
  const { cipherText: mlKemCipherText, sharedSecret: mlKemShared } = ml_kem768.encapsulate(
    recipientPublicKey.mlKemPublicKey,
    options?.mlKemMsg,
  );
  rawEphPriv.fill(0);
  const ciphertext = { x25519EphemeralPublicKey, mlKemCipherText };
  return { ciphertext, sharedSecret: combineHybridKemSecret(x25519Shared, mlKemShared, ciphertext, recipientPublicKey) };
}

/** Decapsulate a 32-byte hybrid X25519 + ML-KEM-768 shared secret using recipient keys. */
export function hybridKemDecapsulate(
  ciphertext: HybridKemCiphertext,
  recipientSecretKey: HybridKemSecretKey,
  recipientPublicKey?: HybridKemPublicKey,
): Uint8Array {
  const x25519Shared = x25519.getSharedSecret(
    recipientSecretKey.x25519PrivateKey,
    ciphertext.x25519EphemeralPublicKey,
  );
  const mlKemShared = ml_kem768.decapsulate(ciphertext.mlKemCipherText, recipientSecretKey.mlKemSecretKey);
  return combineHybridKemSecret(x25519Shared, mlKemShared, ciphertext, recipientPublicKey ?? {
    x25519PublicKey: x25519.getPublicKey(recipientSecretKey.x25519PrivateKey),
    mlKemPublicKey: ml_kem768.getPublicKey(recipientSecretKey.mlKemSecretKey),
  });
}

/**
 * Derive the complete post-quantum identity for one `(rootKey, account, epoch)`.
 * Reuses BrainVault's `derivePqSeed` for FIPS 204 ML-DSA-65 and FIPS 203 ML-KEM-768,
 * plus domain-separated BLAKE3 seeds for X25519-KEM and XMSS-Keccak256.
 */
export async function deriveWalletPqIdentity(
  rootKey: Uint8Array,
  options?: { account?: number; epoch?: number; xmssHeight?: number; domain?: PqKeyDomain },
): Promise<WalletPqIdentity> {
  assertRootKey(rootKey);
  const account = options?.account ?? 0;
  const epoch = options?.epoch ?? 0;
  const xmssHeight = options?.xmssHeight ?? XMSS_DEFAULT_HEIGHT;
  assertUint32(account, 'ACCOUNT');
  assertUint32(epoch, 'EPOCH');
  assertXmssHeight(xmssHeight);
  const domainSuffix = buildDomainSuffix(options?.domain);

  const context = (name: string): Uint8Array => new TextEncoder().encode(`xln/pq/${name}${domainSuffix}`);
  const suiteSeed = async (suite: 'ml-dsa-65' | 'ml-kem-768'): Promise<Uint8Array> => {
    const base = await derivePqSeed(rootKey, { suite, account, epoch });
    if (!domainSuffix) return base;
    const seed = blake3(base, { context: context(`${suite}/v1.0`), dkLen: base.length });
    base.fill(0);
    return seed;
  };
  const mlDsaSeed = await suiteSeed('ml-dsa-65');
  const mlKemSeed = await suiteSeed('ml-kem-768');
  const material = buildDomainMaterial(rootKey, account, epoch);

  try {
    const mlDsaKeys = ml_dsa65.keygen(mlDsaSeed);
    const mlDsaPkHash = toHex0x(keccak_256(mlDsaKeys.publicKey));
    const mlKemKeys = ml_kem768.keygen(mlKemSeed);
    const rawX25519 = blake3(material, { context: context('x25519-kem/v1.0'), dkLen: 32 });
    const x25519PrivateKey = clampX25519Scalar(rawX25519);
    rawX25519.fill(0);
    const x25519PublicKey = x25519.getPublicKey(x25519PrivateKey);

    const xmss = buildXmssKeySet(
      blake3(material, { context: context(`xmss-keccak256-sk/v1.0|h=${xmssHeight}`), dkLen: 32 }),
      blake3(material, { context: context(`xmss-keccak256-pub/v1.0|h=${xmssHeight}`), dkLen: 32 }),
      xmssHeight,
    );

    return {
      account,
      epoch,
      mlDsa65: {
        publicKey: mlDsaKeys.publicKey,
        secretKey: mlDsaKeys.secretKey,
        publicKeyHash: mlDsaPkHash,
        fingerprint: `${mlDsaPkHash.slice(0, 10)}…${mlDsaPkHash.slice(-6)}`,
      },
      hybridKem: {
        publicKey: { x25519PublicKey, mlKemPublicKey: mlKemKeys.publicKey },
        secretKey: { x25519PrivateKey, mlKemSecretKey: mlKemKeys.secretKey },
      },
      xmss,
      guardianInitArgs: {
        initialEpoch: epoch,
        initialXmssRoot: xmss.rootHex,
        initialPubSeed: xmss.pubSeedHex,
        initialXmssHeight: xmssHeight,
        initialMlDsa65PublicKeyHash: mlDsaPkHash,
        initialEip8051Precompile: '0x0000000000000000000000000000000000000000',
      },
    };
  } finally {
    mlDsaSeed.fill(0);
    mlKemSeed.fill(0);
    material.fill(0);
  }
}
