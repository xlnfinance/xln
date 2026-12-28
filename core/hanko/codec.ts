import { bytesToHex, concatBytes } from '@noble/hashes/utils.js';
import { ethers } from 'ethers';
import { hexToBytes } from '../support/bytes/hex-bytes';
import { FailureDispositionError } from '../protocol/errors/failure-taxonomy';

import { decodeHankoAbi, encodeHankoAbi, HANKO_LIMITS } from './abi';
import type {
  HankoEnvelope,
  HankoEnvelopeInput,
  HankoHex,
  HankoRecoveredSignature,
  HankoString,
  HankoWireClaim,
} from '../types/hanko';
import {
  recoverAddressFromDigestSignature,
  signDigestBytesWithPrivateKey,
} from '../account/crypto';
import {
  ECDSA_RECOVER_RECORD_BYTES,
  ECDSA_RECOVER_RESULT_BYTES,
  recoverAddressesBatch,
} from '../protocol/crypto/crypto-pool';
import { MEMO_GENERATION_BYTES, RecencyMemo } from '../support/collections/recency-memo';
import { countOp } from '../support/performance/op-counters';

// Wire type: tuple(bytes32[],bytes,tuple(bytes32,uint256[],uint256[],uint256,uint32,uint32,uint32)[],bytes[])
// laid out by the direct codec in ./abi (byte-identical to AbiCoder).
// Hanko strings are re-decoded several times per input (verify, proposer
// inspection, witness checks, ack validation). Decoding and signature recovery
// are pure functions of their string inputs, so bounded memos are exact.
// One 1000-peer Hub wave carries roughly two current Hankos per Account plus
// their ACK echoes. A 2048-entry clear-all cache repeatedly discarded the
// same signatures mid-wave and paid secp recovery again. Keep a bounded
// rolling working set large enough for several concurrent waves.
const decodedEnvelopes = new RecencyMemo<string, HankoEnvelope>(8_192, MEMO_GENERATION_BYTES);
const recoveredSignatures = new RecencyMemo<string, readonly HankoRecoveredSignature[]>(8_192);

// The byte limit of HankoVerifier.sol; its count limits are HANKO_LIMITS.
export const HANKO_MAX_BYTES = 64 * 1024;
const SECP256K1_HALF_ORDER = hexToBytes('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0');

export class HankoValidationError extends FailureDispositionError {
  constructor(message: string) {
    super('reject', 'HANKO_INVALID', message);
    this.name = 'HankoValidationError';
  }
}

export function invalidHanko(message: string): never {
  throw new HankoValidationError(message);
}

const assertHex = (value: string, label: string): void => {
  if (typeof value !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) invalidHanko(`HANKO_${label}_HEX_INVALID`);
};

export const asHankoBytes32 = (value: string, label: string): HankoHex => {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) invalidHanko(`HANKO_${label}_BYTES32_INVALID`);
  return value.toLowerCase() as HankoHex;
};

/** A signer address in the entity id slot of a board. */
export const addressEntityId = (address: string | Uint8Array): HankoHex =>
  ethers.zeroPadValue(address, 32).toLowerCase() as HankoHex;

const assertUint256 = (value: bigint, label: string): void => {
  if (typeof value !== 'bigint' || value < 0n || value > ethers.MaxUint256) {
    invalidHanko(`HANKO_${label}_UINT256_INVALID`);
  }
};

const assertUint32 = (value: bigint, label: string): void => {
  if (typeof value !== 'bigint' || value < 0n || value > 0xffff_ffffn) {
    invalidHanko(`HANKO_${label}_UINT32_INVALID`);
  }
};

const assertWireClaim = (claim: HankoWireClaim, index: number): void => {
  asHankoBytes32(claim.entityId, `CLAIM_${index}_ENTITY_ID`);
  claim.entityIndexes.forEach((value, member) => assertUint256(value, `CLAIM_${index}_INDEX_${member}`));
  claim.weights.forEach((value, member) => assertUint256(value, `CLAIM_${index}_WEIGHT_${member}`));
  assertUint256(claim.threshold, `CLAIM_${index}_THRESHOLD`);
  assertUint32(claim.boardChangeDelay, `CLAIM_${index}_BOARD_CHANGE_DELAY`);
  assertUint32(claim.controlChangeDelay, `CLAIM_${index}_CONTROL_CHANGE_DELAY`);
  assertUint32(claim.dividendChangeDelay, `CLAIM_${index}_DIVIDEND_CHANGE_DELAY`);
};

/** Bits of the last recovery byte that belong to no signature must be zero. */
const assertRecoveryPadding = (signatures: number, lastByte: number): void => {
  const usedBits = signatures % 8;
  if (usedBits !== 0 && (lastByte >> usedBits) !== 0) invalidHanko('HANKO_PACKED_SIGNATURE_PADDING_NONZERO');
};

const assertContractHankoShape = (envelope: HankoEnvelope): void => {
  if (
    envelope.memberSignatures.length !== 0
    && envelope.memberSignatures.length !== envelope.placeholders.length
  ) invalidHanko('HANKO_MEMBER_SIGNATURES_INVALID');
  const memberCount = envelope.memberSignatures.filter(signature => signature.length > 2).length;
  if (memberCount > HANKO_LIMITS.memberSignatures) invalidHanko('HANKO_PROOF_TOO_LARGE');
  const signatures = signatureCount((envelope.packedSignatures.length - 2) / 2);
  assertRecoveryPadding(signatures, Number.parseInt(envelope.packedSignatures.slice(-2), 16));
  if (envelope.claims.length === 0) invalidHanko('HANKO_CLAIM_REQUIRED');
  const totalEntities = envelope.placeholders.length + signatures + envelope.claims.length;
  if (envelope.claims.length > HANKO_LIMITS.claims || totalEntities > HANKO_LIMITS.entities) {
    invalidHanko('HANKO_PROOF_TOO_LARGE');
  }
  let totalMembers = 0;
  for (const [index, claim] of envelope.claims.entries()) {
    const members = claim.entityIndexes.length;
    if (
      members === 0
      || members !== claim.weights.length
      || members > HANKO_LIMITS.membersPerClaim
    ) invalidHanko(`HANKO_CLAIM_SHAPE_INVALID:${index}`);
    totalMembers += members;
    if (totalMembers > HANKO_LIMITS.totalMembers) invalidHanko('HANKO_PROOF_TOO_LARGE');
  }
};

export const encodeHankoEnvelope = (input: HankoEnvelopeInput): HankoString => {
  const envelope: HankoEnvelope = { ...input, memberSignatures: input.memberSignatures ?? [] };
  assertContractHankoShape(envelope);
  envelope.placeholders.forEach((value, index) => asHankoBytes32(value, `PLACEHOLDER_${index}`));
  assertHex(envelope.packedSignatures, 'PACKED_SIGNATURES');
  envelope.claims.forEach(assertWireClaim);
  envelope.memberSignatures.forEach((value, index) => assertHex(value, `MEMBER_SIGNATURE_${index}`));
  const encoded = encodeHankoAbi(envelope);
  if ((encoded.length - 2) / 2 > HANKO_MAX_BYTES) invalidHanko('HANKO_PROOF_TOO_LARGE');
  return encoded;
};

export const decodeHankoEnvelope = (encoded: HankoString): HankoEnvelope => {
  const memoized = decodedEnvelopes.get(encoded);
  if (memoized) return memoized;
  return decodedEnvelopes.set(encoded, decodeHankoEnvelopeUncached(encoded));
};

/** Whether the first seat of the board that signed decides without another signature. */
export const firstSeatSignsAlone = (encoded: HankoString): boolean => {
  const board = decodeHankoEnvelope(encoded).claims.at(-1);
  return board !== undefined && (board.weights[0] ?? 0n) >= board.threshold;
};

const decodeHankoEnvelopeUncached = (encoded: HankoString): HankoEnvelope => {
  // One Hanko has one text: hashes and replay checks use it, and Rust prints it in lower case.
  if (typeof encoded !== 'string' || !/^0x(?:[0-9a-f]{2})*$/.test(encoded)) invalidHanko('HANKO_ENVELOPE_HEX_INVALID');
  if ((encoded.length - 2) / 2 > HANKO_MAX_BYTES) {
    invalidHanko('HANKO_PROOF_TOO_LARGE');
  }
  let envelope: HankoEnvelope;
  try {
    envelope = decodeHankoAbi(encoded);
  } catch (error) {
    invalidHanko(`HANKO_ABI_DECODE_INVALID:${error instanceof Error ? error.message : String(error)}`);
  }
  // Encoding checks the contract limits, then this text must be the canonical one.
  if (encodeHankoEnvelope(envelope).toLowerCase() !== encoded) {
    invalidHanko('HANKO_ABI_NON_CANONICAL');
  }
  // The memo shares one envelope between all its readers.
  for (const claim of envelope.claims) {
    Object.freeze(claim.entityIndexes);
    Object.freeze(claim.weights);
    Object.freeze(claim);
  }
  Object.freeze(envelope.placeholders);
  Object.freeze(envelope.claims);
  Object.freeze(envelope.memberSignatures);
  return Object.freeze(envelope);
};

const signatureCount = (byteLength: number): number => {
  if (byteLength === 0) return 0;
  const candidate = Math.floor((byteLength * 8) / 513);
  const expected = candidate * 64 + Math.ceil(candidate / 8);
  if (candidate <= 0 || expected !== byteLength) {
    invalidHanko(`HANKO_PACKED_SIGNATURE_LENGTH_INVALID:${byteLength}`);
  }
  return candidate;
};

const isZeroScalar = (bytes: Uint8Array, offset: number): boolean =>
  bytes.subarray(offset, offset + 32).every(byte => byte === 0);

/** Non-zero s in the lower half of the curve order, compared as big-endian bytes without a BigInt. */
export const hasCanonicalS = (signature: Uint8Array): boolean => {
  if (isZeroScalar(signature, 32)) return false;
  for (const [index, limit] of SECP256K1_HALF_ORDER.entries()) {
    const difference = (signature[32 + index] ?? 0) - limit;
    if (difference !== 0) return difference < 0;
  }
  return true;
};

// Hub frames pack hundreds of signatures; parsing r and s through hex text
// and BigInt for the low-s rule was most of Hanko encoding time.
const assertCanonicalSignature = (signature: Uint8Array, index: number): void => {
  if (signature.length !== 65) invalidHanko(`HANKO_SIGNATURE_LENGTH_INVALID:${index}`);
  const recovery = signature[64];
  if (recovery !== 27 && recovery !== 28) invalidHanko(`HANKO_SIGNATURE_RECOVERY_INVALID:${index}`);
  if (isZeroScalar(signature, 0) || !hasCanonicalS(signature)) {
    invalidHanko(`HANKO_SIGNATURE_NON_CANONICAL:${index}`);
  }
};

export const packHankoSignatures = (signatures: readonly Uint8Array[]): HankoHex => {
  if (signatures.length === 0) return '0x';
  signatures.forEach(assertCanonicalSignature);
  const recoveryOffset = signatures.length * 64;
  const packed = new Uint8Array(recoveryOffset + Math.ceil(signatures.length / 8));
  signatures.forEach((signature, index) => {
    packed.set(signature.subarray(0, 64), index * 64);
    const recoveryByte = recoveryOffset + (index >> 3);
    if (signature[64] === 28) packed[recoveryByte] = (packed[recoveryByte] ?? 0) | (1 << (index % 8));
  });
  return `0x${bytesToHex(packed)}`;
};

// Verification consumes bytes. Convert to text only at the public boundary.
const unpackSignatureBytes = (packed: string): Uint8Array[] => {
  assertHex(packed, 'PACKED_SIGNATURES');
  const bytes = hexToBytes(packed);
  const count = signatureCount(bytes.length);
  assertRecoveryPadding(count, bytes.at(-1) ?? 0);
  return Array.from({ length: count }, (_, index) => {
    const recoveryByte = bytes[count * 64 + (index >> 3)] ?? 0;
    const signature = new Uint8Array(65);
    signature.set(bytes.subarray(index * 64, (index + 1) * 64), 0);
    signature[64] = 27 + ((recoveryByte >> (index % 8)) & 1);
    assertCanonicalSignature(signature, index);
    return signature;
  });
};

export const unpackHankoSignatures = (packed: string): readonly HankoHex[] =>
  unpackSignatureBytes(packed).map((signature): HankoHex => `0x${bytesToHex(signature)}`);

export const recoverHankoSignatures = (
  digest: string,
  packed: string,
): readonly HankoRecoveredSignature[] => {
  const key = `${digest}|${packed}`;
  const memoized = recoveredSignatures.get(key);
  if (memoized) return memoized;
  return recoveredSignatures.set(key, recoverHankoSignaturesUncached(digest, packed));
};

const recoverHankoSignaturesUncached = (
  digest: string,
  packed: string,
): readonly HankoRecoveredSignature[] => {
  const digestBytes = hexToBytes(asHankoBytes32(digest, 'DIGEST'));
  const signerIds = new Set<string>();
  return Object.freeze(unpackSignatureBytes(packed).map((signature, index) => {
    const address = recoverAddressFromDigestSignature(digestBytes, signature.slice(0, 64), Number(signature[64]) - 27);
    if (!address) {
      invalidHanko(`HANKO_SIGNATURE_RECOVERY_FAILED:${index}`);
    }
    const signerEntityId = addressEntityId(address);
    if (signerIds.has(signerEntityId)) invalidHanko(`HANKO_DUPLICATE_SIGNER:${signerEntityId}`);
    signerIds.add(signerEntityId);
    return Object.freeze({ signerEntityId });
  }));
};

/**
 * Warm `recoverHankoSignatures` for many (digest, hanko) pairs at once on the
 * worker pool. Pure acceleration: entries that fail to unpack or recover are
 * simply left out, and the synchronous verifier reproduces the exact error
 * later. Never changes what is accepted, only where the curve math runs.
 */
export const primeRecoveredHankoSignatures = async (
  items: ReadonlyArray<Readonly<{ digest: string; hanko: string }>>,
): Promise<number> => {
  type Planned = { key: string; signatures: Uint8Array[]; first: number };
  const planned: Planned[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of items) {
    let signatures: Uint8Array[];
    try {
      const digest = asHankoBytes32(item.digest, 'DIGEST');
      const packed = decodeHankoEnvelope(item.hanko as HankoString).packedSignatures;
      const key = `${digest}|${packed}`;
      if (seen.has(key) || recoveredSignatures.has(key)) continue;
      seen.add(key);
      signatures = unpackSignatureBytes(packed);
      planned.push({ key, signatures, first: total });
    } catch {
      continue;
    }
    total += signatures.length;
  }
  if (total === 0) return 0;
  const records = new Uint8Array(total * ECDSA_RECOVER_RECORD_BYTES);
  for (const plan of planned) {
    const digestBytes = hexToBytes(plan.key.slice(0, 66));
    plan.signatures.forEach((bytes, index) => {
      const base = (plan.first + index) * ECDSA_RECOVER_RECORD_BYTES;
      records.set(digestBytes, base);
      records.set(bytes.subarray(0, 64), base + 32);
      const recovery = bytes[64];
      if (recovery === undefined) throw new Error('SIGNATURE_LENGTH_INVALID');
      records[base + 96] = recovery - 27;
    });
  }
  const addresses = await recoverAddressesBatch(records);
  countOp(addresses ? 'hanko.prime.batch' : 'hanko.prime.noPool', total);
  if (!addresses) return 0;
  let primed = 0;
  for (const plan of planned) {
    if (recoveredSignatures.has(plan.key)) continue;
    const signerIds = new Set<string>();
    let valid = true;
    const recovered = plan.signatures.map((_, index) => {
      const offset = (plan.first + index) * ECDSA_RECOVER_RESULT_BYTES;
      const address = addresses.subarray(offset, offset + ECDSA_RECOVER_RESULT_BYTES);
      if (address.every(byte => byte === 0)) valid = false;
      const signerEntityId = addressEntityId(address);
      if (signerIds.has(signerEntityId)) valid = false;
      signerIds.add(signerEntityId);
      return Object.freeze({ signerEntityId });
    });
    if (!valid) continue;
    recoveredSignatures.set(plan.key, Object.freeze(recovered));
    primed += 1;
  }
  countOp('hanko.prime.primed', primed);
  return primed;
};

/** Exact r || s || 27/28 signature that a packed envelope carries. */
export const signHankoDigest = (digest: string, privateKey: Uint8Array): Uint8Array => {
  const signed = signDigestBytesWithPrivateKey(privateKey, hexToBytes(asHankoBytes32(digest, 'DIGEST')));
  return concatBytes(signed.signature, Uint8Array.of(27 + signed.recovery));
};

export const encodeSignedHanko = ({ digest, privateKeys, ...envelope }: Readonly<{
  digest: string;
  privateKeys: readonly Uint8Array[];
  placeholders: HankoEnvelope['placeholders'];
  claims: HankoEnvelope['claims'];
  memberSignatures?: HankoEnvelope['memberSignatures'];
}>): HankoString => encodeHankoEnvelope({
  ...envelope,
  packedSignatures: packHankoSignatures(privateKeys.map(privateKey => signHankoDigest(digest, privateKey))),
});
