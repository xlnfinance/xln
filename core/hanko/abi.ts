/**
 * Direct ABI codec for the Hanko envelope tuple
 * `tuple(bytes32[],bytes,tuple(bytes32,uint256[],uint256[],uint256,uint32,uint32,uint32)[],bytes[])`
 * (HankoVerifier.HankoBytes: placeholders, packedSignatures, claims, memberSignatures).
 *
 * Byte-identical to `AbiCoder.encode/decode` of that type (differential test in
 * `__tests__/security/hanko/hanko-abi.test.ts`). The generic coder parses
 * fragments, wraps every value in Typed/Result objects and copies bytes per
 * word; a busy hub encodes one envelope per certified output, which made the
 * generic path ~5% of hub CPU. Values are already validated by the caller;
 * this module only lays out words. Decoding is bounds-checked and the caller
 * still enforces canonical form by re-encoding.
 */
import type { HankoEnvelope, HankoHex, HankoWireClaim } from '../types/hanko';

const WORD = 64; // hex chars per 32-byte word
// Lower bound for canonical encodings, even with every variable-length payload empty.
// Offset + four fields + four lengths, then offset + seven fields + two lengths per claim.
export const MIN_MULTI_CLAIM_HEX_LENGTH = 2 + WORD * (9 + 2 * 10);
/**
 * Exact HankoVerifier.sol resource limits. Off-chain consensus must reject a
 * proof which the jurisdiction can never verify; otherwise peers can certify
 * an Account state whose only enforcement evidence is permanently unmineable.
 * The decoder applies them before it allocates arrays.
 */
export const HANKO_LIMITS = {
  entities: 256,
  claims: 64,
  membersPerClaim: 256,
  totalMembers: 1024,
  // Contract (ERC-1271) members per proof; each costs one capped STATICCALL.
  memberSignatures: 8,
} as const;

const uintWord = (value: bigint): string => value.toString(16).padStart(WORD, '0');
const bytes32Word = (value: string): string => value.slice(2).toLowerCase();

/** ABI `bytes`: length word + payload right-padded to a word boundary. */
const bytesEnc = (value: string): string => {
  const hex = value.slice(2).toLowerCase();
  return uintWord(BigInt(hex.length / 2)) + hex + '0'.repeat((WORD - (hex.length % WORD)) % WORD);
};

const wordArrayEnc = (words: readonly string[]): string => uintWord(BigInt(words.length)) + words.join('');

/** Offset of every tail from the start of the heads, then the tails. */
const tailsEnc = (headWords: number, tails: readonly string[]): string => {
  let offset = 32 * headWords;
  let heads = '';
  for (const tail of tails) {
    heads += uintWord(BigInt(offset));
    offset += tail.length / 2;
  }
  return heads + tails.join('');
};

/** ABI array of dynamic items: length word, one offset word per item, then the items. */
const dynamicArrayEnc = (items: readonly string[]): string =>
  uintWord(BigInt(items.length)) + tailsEnc(items.length, items);

const encodeClaim = (claim: HankoWireClaim): string => {
  const indexesOffset = 7 * 32;
  const weightsOffset = indexesOffset + 32 * (1 + claim.entityIndexes.length);
  return bytes32Word(claim.entityId)
    + uintWord(BigInt(indexesOffset))
    + uintWord(BigInt(weightsOffset))
    + uintWord(claim.threshold)
    + uintWord(claim.boardChangeDelay)
    + uintWord(claim.controlChangeDelay)
    + uintWord(claim.dividendChangeDelay)
    + wordArrayEnc(claim.entityIndexes.map(uintWord))
    + wordArrayEnc(claim.weights.map(uintWord));
};

/** `0x`-prefixed lowercase hex, identical to `AbiCoder.encode([HANKO_TYPE], [envelope])`. */
export const encodeHankoAbi = (envelope: HankoEnvelope): string => '0x' + uintWord(32n) + tailsEnc(4, [
  wordArrayEnc(envelope.placeholders.map(bytes32Word)),
  bytesEnc(envelope.packedSignatures),
  dynamicArrayEnc(envelope.claims.map(encodeClaim)),
  dynamicArrayEnc(envelope.memberSignatures.map(bytesEnc)),
]);

/** Every size it returns fits the buffer, so sums of sizes and offsets stay exact. */
class HankoAbiReader {
  constructor(private readonly hex: string) {}

  /** Read the 32-byte word at byte offset `offset`; throws when out of range. */
  word(offset: number): HankoHex {
    const start = offset * 2;
    if (start + WORD > this.hex.length) throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${offset}`);
    return `0x${this.hex.slice(start, start + WORD)}`;
  }

  uint(offset: number): bigint {
    return BigInt(this.word(offset));
  }

  /** Small non-negative integer (lengths / offsets) — anything past the buffer is invalid. */
  size(offset: number): number {
    const value = this.uint(offset);
    if (value > BigInt(this.hex.length / 2)) throw new Error(`HANKO_ABI_SIZE_INVALID:${offset}`);
    return Number(value);
  }

  /** Length of the array at `offset` and the end of its head words. */
  arrayHead(offset: number, maxLength: number, label: string | number): { length: number; end: number } {
    const length = this.size(offset);
    if (length > maxLength) throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:${label}:${length}`);
    const end = offset + 32 * (1 + length);
    if (end > this.hex.length / 2) throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${offset}`);
    return { length, end };
  }

  wordArray<T>(
    offset: number,
    maxLength: number,
    label: string | number,
    read: (offset: number) => T,
  ): { values: T[]; end: number } {
    const { length, end } = this.arrayHead(offset, maxLength, label);
    return { values: Array.from({ length }, (_, index) => read(offset + 32 * (1 + index))), end };
  }

  /** Items stand after the heads, each after the end of the one before it. */
  dynamicArray<T>(
    offset: number,
    maxLength: number,
    label: string,
    itemLabel: string,
    read: (offset: number, index: number) => { value: T; end: number },
  ): { values: T[]; end: number } {
    const head = this.arrayHead(offset, maxLength, label);
    let end = head.end;
    const values = Array.from({ length: head.length }, (_, index) => {
      const itemAt = offset + 32 + this.size(offset + 32 * (1 + index));
      requireMinOffset(itemAt, end, `${itemLabel}_${index}`);
      const item = read(itemAt, index);
      end = item.end;
      return item.value;
    });
    return { values, end };
  }

  /** AbiCoder masks fixed-width integers to their size; the canonical re-encode rejects the excess. */
  uint32(offset: number): bigint {
    return this.uint(offset) & 0xffff_ffffn;
  }

  bytes(offset: number): { value: HankoHex; end: number } {
    const length = this.size(offset);
    const start = (offset + 32) * 2;
    const end = start + length * 2;
    if (end > this.hex.length) throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${offset}`);
    return { value: `0x${this.hex.slice(start, end)}`, end: offset + 32 + Math.ceil(length / 32) * 32 };
  }
}

const requireMinOffset = (offset: number, minOffset: number, label: string): void => {
  if (offset < minOffset) {
    throw new Error(`HANKO_ABI_OFFSET_ORDER_INVALID:${label}:${offset}:${minOffset}`);
  }
};

/**
 * Decode `AbiCoder.encode([HANKO_TYPE], [envelope])`. Input must be `0x` +
 * even-length lowercase hex (the caller checks it). Structural violations
 * throw `HANKO_ABI_*`; like AbiCoder, trailing bytes and oversized fixed-width
 * integers decode leniently — the caller re-encodes to reject every
 * non-canonical layout.
 */
export const decodeHankoAbi = (encoded: string): HankoEnvelope => {
  const reader = new HankoAbiReader(encoded.slice(2));
  const tuple = reader.size(0);
  requireMinOffset(tuple, 32, 'tuple');
  const placeholdersAt = tuple + reader.size(tuple);
  const packedAt = tuple + reader.size(tuple + 32);
  const claimsAt = tuple + reader.size(tuple + 64);
  const membersAt = tuple + reader.size(tuple + 96);

  requireMinOffset(placeholdersAt, tuple + 128, 'placeholders');
  const placeholders = reader.wordArray(
    placeholdersAt, HANKO_LIMITS.entities, 'placeholders', offset => reader.word(offset),
  );
  requireMinOffset(packedAt, placeholders.end, 'packed');
  const packed = reader.bytes(packedAt);
  requireMinOffset(claimsAt, packed.end, 'claims');

  const uints = (offset: number) =>
    reader.wordArray(offset, HANKO_LIMITS.membersPerClaim, offset, at => reader.uint(at));
  let totalMembers = 0;
  const claims = reader.dynamicArray(claimsAt, HANKO_LIMITS.claims, 'claims', 'claim', (claimAt, index) => {
    const indexesAt = claimAt + reader.size(claimAt + 32);
    const weightsAt = claimAt + reader.size(claimAt + 64);
    requireMinOffset(indexesAt, claimAt + 224, `claim_${index}_indexes`);
    const indexes = uints(indexesAt);
    requireMinOffset(weightsAt, indexes.end, `claim_${index}_weights`);
    const weights = uints(weightsAt);
    totalMembers += indexes.values.length;
    if (totalMembers > HANKO_LIMITS.totalMembers) {
      throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:totalMembers:${totalMembers}`);
    }
    const value: HankoWireClaim = {
      entityId: reader.word(claimAt),
      entityIndexes: indexes.values,
      weights: weights.values,
      threshold: reader.uint(claimAt + 96),
      boardChangeDelay: reader.uint32(claimAt + 128),
      controlChangeDelay: reader.uint32(claimAt + 160),
      dividendChangeDelay: reader.uint32(claimAt + 192),
    };
    return { value, end: weights.end };
  });
  requireMinOffset(membersAt, claims.end, 'members');
  const members = reader.dynamicArray(
    membersAt, HANKO_LIMITS.entities, 'members', 'member', offset => reader.bytes(offset),
  );
  return {
    placeholders: placeholders.values,
    packedSignatures: packed.value,
    claims: claims.values,
    memberSignatures: members.values,
  };
};
