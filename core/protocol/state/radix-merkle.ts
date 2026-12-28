/**
 * Fixed-radix Merkle node hashing for the persistent consensus/storage maps.
 * Key functions: domain-separated leaf, branch and extension hashes plus path packing.
 * Human-audit importance: 99/100 — roots bind large state without iteration ambiguity.
 */
import { writeHexBytes } from '../../support/bytes/hex-bytes';
import { computeIntegrityDigest } from '../../support/bytes/integrity-checksum';

export const RADIX_MERKLE_RADICES = [2, 4, 16, 256] as const;
export type RadixMerkleRadix = (typeof RADIX_MERKLE_RADICES)[number];

export const EMPTY_RADIX_MERKLE_ROOT = `0x${'00'.repeat(32)}`;

const UTF8_ENCODER = new TextEncoder();

const hexByteLength = (hex: string): number => {
  if (typeof hex !== 'string' || hex.length < 4) throw new Error(`RADIX_MERKLE_HASH_HEX_INVALID:${hex}`);
  return (hex.length - 2) >> 1;
};

const writeHexInto = (target: Uint8Array, offset: number, hex: string): number => {
  if (!writeHexBytes(target, offset, hex)) throw new Error(`RADIX_MERKLE_HASH_HEX_INVALID:${hex}`);
  return hexByteLength(hex);
};

/** Raw UTF-8 key with an explicit byte length; prefix-free and never hashed. */
export const encodeRawRadixTextKey = (value: string): Uint8Array => {
  const raw = UTF8_ENCODER.encode(value);
  if (raw.length > 0xffff) throw new Error(`RADIX_MERKLE_TEXT_KEY_TOO_LONG:${raw.length}`);
  const out = new Uint8Array(2 + raw.length);
  out[0] = raw.length >>> 8;
  out[1] = raw.length & 0xff;
  out.set(raw, 2);
  return out;
};

const LEAF_DOMAIN = encodeRawRadixTextKey('xln.storage.merkle.leaf.v1');
const BRANCH_DOMAIN = encodeRawRadixTextKey('xln.storage.merkle.branch.v1');
const EXTENSION_DOMAIN = encodeRawRadixTextKey('xln.storage.merkle.extension.v1');

const radixMerkleBitsPerSlot = (radix: RadixMerkleRadix): number =>
  Math.log2(radix);

const radixTag = (radix: RadixMerkleRadix): number => radix === 256 ? 0xff : radix;

export const radixMerklePathSlots = (key: Uint8Array, radix: RadixMerkleRadix): number[] => {
  if (radix === 16) {
    // Hot radix: two nibbles per byte, preallocated.
    const slots: number[] = new Array(key.length * 2);
    for (let index = 0; index < key.length; index += 1) {
      const byte = key[index];
      if (byte === undefined) continue;
      slots[index * 2] = byte >>> 4;
      slots[index * 2 + 1] = byte & 0x0f;
    }
    return slots;
  }
  const bitsPerSlot = radixMerkleBitsPerSlot(radix);
  const mask = radix - 1;
  const slots: number[] = [];
  for (const byte of key) {
    for (let bitOffset = 0; bitOffset < 8; bitOffset += bitsPerSlot) {
      slots.push((byte >>> (8 - bitsPerSlot - bitOffset)) & mask);
    }
  }
  return slots;
};

export const computeRadixMerkleLeafHash = (
  key: Uint8Array,
  value: Uint8Array,
  digest: (preimage: Uint8Array) => string = computeIntegrityDigest,
): string => {
  const payload = new Uint8Array(LEAF_DOMAIN.length + key.length + value.length);
  payload.set(LEAF_DOMAIN, 0);
  payload.set(key, LEAF_DOMAIN.length);
  payload.set(value, LEAF_DOMAIN.length + key.length);
  return digest(payload);
};

/** Hash leaf straight from `0x`-prefixed value digest hex without an intermediate byte copy. */
export const computeRadixMerkleLeafHashFromHex = (
  key: Uint8Array,
  valueHex: string,
): string => {
  const valueBytes = hexByteLength(valueHex);
  const payload = new Uint8Array(LEAF_DOMAIN.length + key.length + valueBytes);
  payload.set(LEAF_DOMAIN, 0);
  payload.set(key, LEAF_DOMAIN.length);
  writeHexInto(payload, LEAF_DOMAIN.length + key.length, valueHex);
  return computeIntegrityDigest(payload);
};

/** Dense slot form used by the persistent Patricia hot path; zero intermediate arrays. */
export const computeRadixMerkleBranchHashFromSlots = (
  radix: RadixMerkleRadix,
  children: readonly (string | undefined)[],
): string => {
  if (children.length !== radix) {
    throw new Error(`RADIX_MERKLE_BRANCH_WIDTH_INVALID:${children.length}:${radix}`);
  }
  let entriesBytes = 0;
  for (let slot = 0; slot < children.length; slot += 1) {
    const hash = children[slot];
    if (hash !== undefined) entriesBytes += 1 + hexByteLength(hash);
  }
  if (entriesBytes === 0) return EMPTY_RADIX_MERKLE_ROOT;
  // One preimage buffer per branch directly from dense child slots.
  const payload = new Uint8Array(BRANCH_DOMAIN.length + 1 + entriesBytes);
  payload.set(BRANCH_DOMAIN, 0);
  let offset = BRANCH_DOMAIN.length;
  payload[offset++] = radixTag(radix);
  for (let slot = 0; slot < children.length; slot += 1) {
    const hash = children[slot];
    if (hash === undefined) continue;
    payload[offset++] = slot;
    offset += writeHexInto(payload, offset, hash);
  }
  return computeIntegrityDigest(payload);
};

export const packRadixMerklePath = (radix: RadixMerkleRadix, path: readonly number[]): Uint8Array => {
  if (path.length > 0xffff) {
    throw new Error(`RADIX_MERKLE_UINT16_OUT_OF_RANGE: ${path.length}`);
  }
  const bitsPerSlot = radixMerkleBitsPerSlot(radix);
  const slotsPerByte = 8 / bitsPerSlot;
  const encoded = new Uint8Array(2 + Math.ceil(path.length / slotsPerByte));
  encoded[0] = path.length >>> 8;
  encoded[1] = path.length & 0xff;
  for (let index = 0; index < path.length; index += 1) {
    const slot = path[index] ?? 0;
    if (!Number.isSafeInteger(slot) || slot < 0 || slot >= radix) {
      throw new Error(`RADIX_MERKLE_INVALID_SLOT:${radix}:${slot}`);
    }
    const byteIndex = 2 + Math.floor(index / slotsPerByte);
    const shift = 8 - bitsPerSlot * ((index % slotsPerByte) + 1);
    encoded[byteIndex] = (encoded[byteIndex] ?? 0) | (slot << shift);
  }
  return encoded;
};

/** Exact inverse used by typed LevelDB keys; non-zero padding is rejected. */
export const unpackRadixMerklePath = (
  radix: RadixMerkleRadix,
  encoded: Uint8Array,
): number[] => {
  const highLength = encoded[0];
  const lowLength = encoded[1];
  if (highLength === undefined || lowLength === undefined) {
    throw new Error('RADIX_MERKLE_PATH_TRUNCATED');
  }
  const length = (highLength << 8) | lowLength;
  const bitsPerSlot = radixMerkleBitsPerSlot(radix);
  const slotsPerByte = 8 / bitsPerSlot;
  const byteLength = Math.ceil(length / slotsPerByte);
  if (encoded.byteLength !== byteLength + 2) throw new Error('RADIX_MERKLE_PATH_LENGTH_INVALID');
  const path: number[] = [];
  for (let index = 0; index < length; index += 1) {
    const byte = encoded[2 + Math.floor(index / slotsPerByte)];
    if (byte === undefined) throw new Error('RADIX_MERKLE_PATH_LENGTH_INVALID');
    const shift = 8 - bitsPerSlot * ((index % slotsPerByte) + 1);
    path.push((byte >>> shift) & (radix - 1));
  }
  const usedBits = length * bitsPerSlot;
  const paddingBits = byteLength * 8 - usedBits;
  const lastByte = encoded[encoded.byteLength - 1];
  if (paddingBits > 0 && lastByte !== undefined && (lastByte & ((1 << paddingBits) - 1)) !== 0) {
    throw new Error('RADIX_MERKLE_PATH_PADDING_INVALID');
  }
  return path;
};

export const computeRadixMerkleEdgeHash = (
  radix: RadixMerkleRadix,
  parentPath: readonly number[],
  childKind: 'branch' | 'leaf',
  childPath: readonly number[],
  childNodeHash: string,
): string => {
  if (childKind === 'leaf') return childNodeHash;
  const segment = childPath.slice(parentPath.length + 1);
  if (segment.length === 0) return childNodeHash;
  const packed = packRadixMerklePath(radix, segment);
  const hashOffset = EXTENSION_DOMAIN.length + 1 + packed.length;
  const payload = new Uint8Array(hashOffset + hexByteLength(childNodeHash));
  payload.set(EXTENSION_DOMAIN, 0);
  payload[EXTENSION_DOMAIN.length] = radixTag(radix);
  payload.set(packed, EXTENSION_DOMAIN.length + 1);
  writeHexInto(payload, hashOffset, childNodeHash);
  return computeIntegrityDigest(payload);
};
