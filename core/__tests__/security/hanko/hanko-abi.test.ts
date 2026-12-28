import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { decodeHankoAbi, encodeHankoAbi } from '../../../hanko/abi';
import type { HankoEnvelope, HankoHex, HankoWireClaim } from '../../../types/hanko';

const HANKO_TYPE = ethers.ParamType.from(
  'tuple(bytes32[],bytes,tuple(bytes32,uint256[],uint256[],uint256,uint32,uint32,uint32)[],bytes[])',
);
const CODER = ethers.AbiCoder.defaultAbiCoder();

// Deterministic PRNG so failures reproduce.
let seed = 0x9e3779b9;
const rand = (): number => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x1_0000_0000;
};
const randInt = (max: number): number => Math.floor(rand() * (max + 1));
const randHex = (bytes: number): HankoHex => {
  let out: HankoHex = '0x';
  for (let index = 0; index < bytes; index += 1) out = `${out}${randInt(255).toString(16).padStart(2, '0')}`;
  return out;
};
const randUint = (bits: number): bigint => {
  const bytes = Math.ceil(bits / 8);
  const value = BigInt(randHex(bytes)) & ((1n << BigInt(bits)) - 1n);
  return rand() < 0.2 ? 0n : value;
};
const randEnvelope = (): HankoEnvelope => {
  const placeholders = Array.from({ length: randInt(4) }, () => randHex(32));
  const packed = randHex(rand() < 0.2 ? 0 : randInt(3) * 64 + randInt(1) + (rand() < 0.5 ? 1 : 0));
  const claims = Array.from({ length: randInt(4) }, () => {
    const members = randInt(5);
    return {
      entityId: randHex(32),
      entityIndexes: Array.from({ length: members }, () => randUint(256)),
      weights: Array.from({ length: rand() < 0.8 ? members : randInt(5) }, () => randUint(256)),
      threshold: randUint(256),
      boardChangeDelay: randUint(32),
      controlChangeDelay: randUint(32),
      dividendChangeDelay: randUint(32),
    };
  });
  const memberSignatures =
    rand() < 0.5
      ? []
      : Array.from({ length: rand() < 0.7 ? placeholders.length : randInt(4) }, () =>
          randHex(rand() < 0.4 ? 0 : randInt(90)),
        );
  return { placeholders, packedSignatures: packed, claims, memberSignatures };
};

const toAbiValue = (envelope: HankoEnvelope): unknown[] => [[
  envelope.placeholders,
  envelope.packedSignatures,
  envelope.claims.map(claim => [
    claim.entityId,
    claim.entityIndexes,
    claim.weights,
    claim.threshold,
    claim.boardChangeDelay,
    claim.controlChangeDelay,
    claim.dividendChangeDelay,
  ]),
  envelope.memberSignatures,
]];

const normalize = (decoded: ethers.Result): HankoEnvelope => {
  const tuple = decoded[0] as ethers.Result;
  return {
    placeholders: Array.from(tuple[0] as ethers.Result) as HankoHex[],
    packedSignatures: tuple[1] as HankoHex,
    claims: Array.from(tuple[2] as ethers.Result).map(claim => {
      const values = Array.from(claim as ethers.Result);
      return {
        entityId: values[0] as HankoHex,
        entityIndexes: Array.from(values[1] as ethers.Result) as bigint[],
        weights: Array.from(values[2] as ethers.Result) as bigint[],
        threshold: values[3] as bigint,
        boardChangeDelay: values[4] as bigint,
        controlChangeDelay: values[5] as bigint,
        dividendChangeDelay: values[6] as bigint,
      };
    }),
    memberSignatures: Array.from(tuple[3] as ethers.Result) as HankoHex[],
  };
};

/** One member with index 0, weight 1 and threshold 1. */
const singleClaim = (boardChangeDelay = 0n): HankoWireClaim => ({
  entityId: randHex(32),
  entityIndexes: [0n],
  weights: [1n],
  threshold: 1n,
  boardChangeDelay,
  controlChangeDelay: 0n,
  dividendChangeDelay: 0n,
});

describe('direct Hanko ABI codec', () => {
  test('encodes byte-identically to AbiCoder and decodes what AbiCoder decodes', () => {
    for (let round = 0; round < 3000; round += 1) {
      const envelope = randEnvelope();
      const reference = CODER.encode([HANKO_TYPE], toAbiValue(envelope));
      expect(encodeHankoAbi(envelope)).toBe(reference);
      expect(decodeHankoAbi(reference)).toEqual(normalize(CODER.decode([HANKO_TYPE], reference)));
      expect(encodeHankoAbi(decodeHankoAbi(reference))).toBe(reference);
    }
  }, 30_000);

  test('empty envelope matches AbiCoder', () => {
    const empty: HankoEnvelope = { placeholders: [], packedSignatures: '0x', claims: [], memberSignatures: [] };
    const reference = CODER.encode([HANKO_TYPE], toAbiValue(empty));
    expect(encodeHankoAbi(empty)).toBe(reference);
    expect(decodeHankoAbi(reference)).toEqual(empty);
  });

  test('rejects truncated input and mirrors AbiCoder leniency elsewhere', () => {
    const encoded = encodeHankoAbi({
      placeholders: [randHex(32)],
      packedSignatures: randHex(65),
      claims: [singleClaim()],
      memberSignatures: [randHex(70)],
    });
    expect(() => decodeHankoAbi(encoded.slice(0, encoded.length - 64))).toThrow('HANKO_ABI_OUT_OF_BOUNDS');
    expect(() => decodeHankoAbi('0x')).toThrow('HANKO_ABI_OUT_OF_BOUNDS');
    // Trailing bytes and oversized uint32 words decode like AbiCoder (the
    // canonical re-encode in hanko/codec is what rejects them).
    expect(decodeHankoAbi(`${encoded}00`)).toEqual(normalize(CODER.decode([HANKO_TYPE], `${encoded}00`)));
    const wide = encodeHankoAbi({
      placeholders: [], packedSignatures: '0x', claims: [singleClaim((1n << 32n) | 7n)], memberSignatures: [],
    });
    expect(decodeHankoAbi(wide)).toEqual(normalize(CODER.decode([HANKO_TYPE], wide)));
    expect(encodeHankoAbi(decodeHankoAbi(wide))).not.toBe(wide);
  });
  test('rejects oversized lengths and overlapping offsets before allocation', () => {
    const valid = encodeHankoAbi({
      placeholders: [randHex(32)],
      packedSignatures: randHex(65),
      claims: [singleClaim()],
      memberSignatures: [randHex(70)],
    });
    // Set placeholders offset to overlap tuple header (0x20 < 0x80).
    const overlapped = `${valid.slice(0, 2 + 64)}${'20'.padStart(64, '0')}${valid.slice(2 + 128)}`;
    expect(() => decodeHankoAbi(overlapped)).toThrow('HANKO_ABI_OFFSET_ORDER_INVALID:placeholders');
    // Construct a minimal header with placeholderCount = 257 (exceeds MAX_ENTITIES=256).
    const word = (n: number) => n.toString(16).padStart(64, '0');
    const oversized = `0x${word(32)}${word(128)}${word(192)}${word(224)}${word(256)}${word(257)}${word(0)}${word(0)}${word(0)}`;
    expect(() => decodeHankoAbi(oversized)).toThrow('HANKO_ABI_ARRAY_TOO_LARGE:placeholders:257');
  });
});
