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

const WORD = 64; // hex chars per 32-byte word
// Lower bound for canonical encodings, even with every variable-length payload empty.
// Offset + four fields + four lengths, then offset + seven fields + two lengths per claim.
export const MIN_MULTI_CLAIM_HEX_LENGTH = 2 + WORD * (9 + 2 * 10);
const HEX_WORD_RE = /^[0-9a-f]{64}$/;
// Mirror HankoVerifier.sol / core/hanko/codec.ts bounds so malformed ABI
// payloads fail before allocating arrays.
const HANKO_ABI_LIMITS = {
  MAX_ENTITIES: 256,
  MAX_CLAIMS: 64,
  MAX_MEMBERS_PER_CLAIM: 256,
  MAX_TOTAL_MEMBERS: 1024,
} as const;

export type HankoAbiClaim = readonly [
  entityId: string,
  entityIndexes: readonly bigint[],
  weights: readonly bigint[],
  threshold: bigint,
  boardChangeDelay: bigint,
  controlChangeDelay: bigint,
  dividendChangeDelay: bigint,
];

export type HankoAbiEnvelope = readonly [
  placeholders: readonly string[],
  packedSignatures: string,
  claims: readonly HankoAbiClaim[],
  memberSignatures: readonly string[],
];

const uintWord = (value: bigint): string => value.toString(16).padStart(WORD, '0');
const bytes32Word = (value: string): string => value.slice(2).toLowerCase();

/** ABI `bytes`: length word + payload right-padded to a word boundary. */
const bytesEnc = (value: string): string => {
  const hex = value.slice(2).toLowerCase();
  return uintWord(BigInt(hex.length / 2)) + hex + '0'.repeat((WORD - (hex.length % WORD)) % WORD);
};

/** ABI `bytes[]`: length word, one offset word per item, then each `bytes` tail. */
const bytesArrayEnc = (values: readonly string[]): string => {
  let heads = '';
  let tails = '';
  let offset = 32 * values.length;
  for (const value of values) {
    const encoded = bytesEnc(value);
    heads += uintWord(BigInt(offset));
    tails += encoded;
    offset += encoded.length / 2;
  }
  return uintWord(BigInt(values.length)) + heads + tails;
};

const uintArray = (values: readonly bigint[]): string => {
  let out = uintWord(BigInt(values.length));
  for (const value of values) out += uintWord(value);
  return out;
};

const encodeClaim = (claim: HankoAbiClaim): string => {
  const [entityId, indexes, weights, threshold, board, control, dividend] = claim;
  const indexesOffset = 7 * 32;
  const weightsOffset = indexesOffset + 32 * (1 + indexes.length);
  return bytes32Word(entityId)
    + uintWord(BigInt(indexesOffset))
    + uintWord(BigInt(weightsOffset))
    + uintWord(threshold)
    + uintWord(board)
    + uintWord(control)
    + uintWord(dividend)
    + uintArray(indexes)
    + uintArray(weights);
};

/** `0x`-prefixed lowercase hex, identical to `AbiCoder.encode([HANKO_TYPE], [envelope])`. */
export const encodeHankoAbi = (envelope: HankoAbiEnvelope): string => {
  const [placeholders, packed, claims, memberSignatures] = envelope;

  let placeholdersEnc = uintWord(BigInt(placeholders.length));
  for (const placeholder of placeholders) {
    placeholdersEnc += bytes32Word(placeholder);
  }
  const packedEnc = bytesEnc(packed);

  const claimEncodings = claims.map(encodeClaim);
  let claimsHeads = '';
  let claimsTails = '';
  let claimOffset = 32 * claims.length;
  for (const encoded of claimEncodings) {
    claimsHeads += uintWord(BigInt(claimOffset));
    claimsTails += encoded;
    claimOffset += encoded.length / 2;
  }
  const claimsEnc = uintWord(BigInt(claims.length)) + claimsHeads + claimsTails;
  const membersEnc = bytesArrayEnc(memberSignatures);

  const placeholdersOffset = 4 * 32;
  const packedOffset = placeholdersOffset + placeholdersEnc.length / 2;
  const claimsOffset = packedOffset + packedEnc.length / 2;
  const membersOffset = claimsOffset + claimsEnc.length / 2;
  return '0x'
    + uintWord(32n)
    + uintWord(BigInt(placeholdersOffset))
    + uintWord(BigInt(packedOffset))
    + uintWord(BigInt(claimsOffset))
    + uintWord(BigInt(membersOffset))
    + placeholdersEnc
    + packedEnc
    + claimsEnc
    + membersEnc;
};

class HankoAbiReader {
  constructor(private readonly hex: string) {}

  /** Read the 32-byte word at byte offset `offset`; throws when out of range. */
  word(offset: number): string {
    const start = offset * 2;
    if (!Number.isSafeInteger(offset) || offset < 0 || start + WORD > this.hex.length) {
      throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${offset}`);
    }
    return this.hex.slice(start, start + WORD);
  }

  uint(offset: number): bigint {
    return BigInt(`0x${this.word(offset)}`);
  }

  /** Small non-negative integer (lengths / offsets) — anything past the buffer is invalid. */
  size(offset: number): number {
    const value = this.uint(offset);
    if (value > BigInt(this.hex.length / 2)) throw new Error(`HANKO_ABI_SIZE_INVALID:${offset}`);
    return Number(value);
  }

  bytes32(offset: number): string {
    const word = this.word(offset);
    if (!HEX_WORD_RE.test(word)) throw new Error(`HANKO_ABI_WORD_INVALID:${offset}`);
    return `0x${word}`;
  }

  uintArray(offset: number, maxLength: number): { values: bigint[]; end: number } {
    const length = this.size(offset);
    if (length > maxLength) throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:${offset}:${length}`);
    const end = offset + 32 * (1 + length);
    if (!Number.isSafeInteger(end) || end > this.hex.length / 2) {
      throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${offset}`);
    }
    const values: bigint[] = new Array(length);
    for (let index = 0; index < length; index += 1) values[index] = this.uint(offset + 32 * (1 + index));
    return { values, end };
  }

  /** AbiCoder masks fixed-width integers to their size; the canonical re-encode rejects the excess. */
  uint32(offset: number): bigint {
    return this.uint(offset) & 0xffff_ffffn;
  }

  bytesWithEnd(offset: number): { value: string; end: number } {
    const length = this.size(offset);
    const start = (offset + 32) * 2;
    const end = start + length * 2;
    if (!Number.isSafeInteger(end) || end > this.hex.length) {
      throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${offset}`);
    }
    const paddedBytes = 32 + Math.ceil(length / 32) * 32;
    return { value: `0x${this.hex.slice(start, end)}`, end: offset + paddedBytes };
  }

  bytes(offset: number): string {
    return this.bytesWithEnd(offset).value;
  }
}

const requireMinOffset = (offset: number, minOffset: number, label: string): void => {
  if (!Number.isSafeInteger(offset) || offset < minOffset) {
    throw new Error(`HANKO_ABI_OFFSET_ORDER_INVALID:${label}:${offset}:${minOffset}`);
  }
};

/**
 * Decode `AbiCoder.encode([HANKO_TYPE], [envelope])`. Input must be `0x` +
 * even-length lowercase hex (the caller normalises). Structural violations
 * throw `HANKO_ABI_*`; like AbiCoder, trailing bytes and oversized fixed-width
 * integers decode leniently — the caller re-encodes to reject every
 * non-canonical layout.
 */
export const decodeHankoAbi = (encoded: string): HankoAbiEnvelope => {
  const hex = encoded.slice(2);
  const byteLength = hex.length / 2;
  const reader = new HankoAbiReader(hex);
  const tuple = reader.size(0);
  requireMinOffset(tuple, 32, 'tuple');
  const placeholdersAt = tuple + reader.size(tuple);
  const packedAt = tuple + reader.size(tuple + 32);
  const claimsAt = tuple + reader.size(tuple + 64);
  const membersAt = tuple + reader.size(tuple + 96);
  requireMinOffset(placeholdersAt, tuple + 128, 'placeholders');

  const placeholderCount = reader.size(placeholdersAt);
  if (placeholderCount > HANKO_ABI_LIMITS.MAX_ENTITIES) {
    throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:placeholders:${placeholderCount}`);
  }
  const placeholdersEnd = placeholdersAt + 32 * (1 + placeholderCount);
  if (!Number.isSafeInteger(placeholdersEnd) || placeholdersEnd > byteLength) {
    throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${placeholdersAt}`);
  }
  requireMinOffset(packedAt, placeholdersEnd, 'packed');
  const placeholders: string[] = new Array(placeholderCount);
  for (let index = 0; index < placeholderCount; index += 1) {
    placeholders[index] = reader.bytes32(placeholdersAt + 32 * (1 + index));
  }
  const packedResult = reader.bytesWithEnd(packedAt);
  requireMinOffset(claimsAt, packedResult.end, 'claims');

  const claimCount = reader.size(claimsAt);
  if (claimCount > HANKO_ABI_LIMITS.MAX_CLAIMS) {
    throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:claims:${claimCount}`);
  }
  const claimsBase = claimsAt + 32;
  const claimsHeadEnd = claimsBase + 32 * claimCount;
  if (!Number.isSafeInteger(claimsHeadEnd) || claimsHeadEnd > byteLength) {
    throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${claimsAt}`);
  }
  let claimCursor = claimsHeadEnd;
  let totalMembers = 0;
  const claims: HankoAbiClaim[] = new Array(claimCount);
  for (let index = 0; index < claimCount; index += 1) {
    const claimAt = claimsBase + reader.size(claimsBase + 32 * index);
    requireMinOffset(claimAt, claimCursor, `claim_${index}`);
    const indexesAt = claimAt + reader.size(claimAt + 32);
    const weightsAt = claimAt + reader.size(claimAt + 64);
    requireMinOffset(indexesAt, claimAt + 224, `claim_${index}_indexes`);
    const indexes = reader.uintArray(indexesAt, HANKO_ABI_LIMITS.MAX_MEMBERS_PER_CLAIM);
    requireMinOffset(weightsAt, indexes.end, `claim_${index}_weights`);
    const weights = reader.uintArray(weightsAt, HANKO_ABI_LIMITS.MAX_MEMBERS_PER_CLAIM);
    totalMembers += indexes.values.length;
    if (totalMembers > HANKO_ABI_LIMITS.MAX_TOTAL_MEMBERS) {
      throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:totalMembers:${totalMembers}`);
    }
    claims[index] = [
      reader.bytes32(claimAt),
      indexes.values,
      weights.values,
      reader.uint(claimAt + 96),
      reader.uint32(claimAt + 128),
      reader.uint32(claimAt + 160),
      reader.uint32(claimAt + 192),
    ];
    claimCursor = weights.end;
  }
  requireMinOffset(membersAt, claimCursor, 'members');

  const memberCount = reader.size(membersAt);
  if (memberCount > HANKO_ABI_LIMITS.MAX_ENTITIES) {
    throw new Error(`HANKO_ABI_ARRAY_TOO_LARGE:members:${memberCount}`);
  }
  const membersBase = membersAt + 32;
  const membersHeadEnd = membersBase + 32 * memberCount;
  if (!Number.isSafeInteger(membersHeadEnd) || membersHeadEnd > byteLength) {
    throw new Error(`HANKO_ABI_OUT_OF_BOUNDS:${membersAt}`);
  }
  let memberCursor = membersHeadEnd;
  const memberSignatures: string[] = new Array(memberCount);
  for (let index = 0; index < memberCount; index += 1) {
    const memberAt = membersBase + reader.size(membersBase + 32 * index);
    requireMinOffset(memberAt, memberCursor, `member_${index}`);
    const decoded = reader.bytesWithEnd(memberAt);
    memberSignatures[index] = decoded.value;
    memberCursor = decoded.end;
  }
  return [placeholders, packedResult.value, claims, memberSignatures];
};
