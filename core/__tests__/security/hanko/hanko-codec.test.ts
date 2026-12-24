import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import {
  decodeHankoEnvelope,
  encodeHankoEnvelope,
  encodeSignedHanko,
  firstSeatSignsAlone,
  packHankoSignatures,
  recoverHankoSignatures,
  unpackHankoSignatures,
} from '../../../hanko/codec';
import { hashHankoBoardClaim } from '../../../hanko/claims';

const digest = ethers.keccak256(ethers.toUtf8Bytes('canonical Hanko codec'));

const signature = (index: number): Uint8Array => {
  const key = new ethers.SigningKey(ethers.toBeHex(index + 1, 32));
  const signed = key.sign(digest);
  return ethers.getBytes(ethers.concat([signed.r, signed.s, ethers.toBeHex(signed.v, 1)]));
};

describe('canonical Hanko wire codec', () => {
  // Envelope golden re-derived 2026-09-04 with plain AbiCoder over the single
  // 4-field HankoBytes tuple {placeholders, packedSignatures, claims, memberSignatures}.
  test('matches the independently pinned v1 Board and envelope golden hashes', () => {
    const key = ethers.getBytes(ethers.toBeHex(1n, 32));
    const goldenDigest = ethers.keccak256(ethers.toUtf8Bytes('xln:hanko:v1:golden'));
    const member = ethers.zeroPadValue(new ethers.Wallet(ethers.hexlify(key)).address, 32).toLowerCase() as `0x${string}`;
    const delays = { boardChangeDelay: 11n, controlChangeDelay: 12n, dividendChangeDelay: 13n };
    const entityId = hashHankoBoardClaim({
      entityId: ethers.ZeroHash,
      members: [{ entityId: member, weight: 1n }],
      threshold: 1n,
      delays,
    });
    const hanko = encodeSignedHanko({
      digest: goldenDigest,
      privateKeys: [key],
      placeholders: [],
      claims: [{ entityId, entityIndexes: [0n], weights: [1n], threshold: 1n, ...delays }],
    });
    expect(entityId).toBe('0xe3d6aa2ac02777d0796e2996d73c3e203011357aff8b877ee86beab827a8e4f0');
    expect(ethers.keccak256(hanko)).toBe('0x2ff6529255ffbfc79b506c9c3dce1a61bf644942ad38b5c1dcbd63617af6173f');
  });

  test.each([
    [[1n, 1n], 1n, true],
    [[1n, 1n], 2n, false],
    [[1n, 2n], 2n, false],
    [[2n, 1n], 2n, true],
  ])('the first seat of a board with votes %p and threshold %p signs alone: %p', (weights, threshold, alone) => {
    expect(firstSeatSignsAlone(encodeHankoEnvelope({
      placeholders: [ethers.zeroPadValue('0x01', 32) as `0x${string}`, ethers.zeroPadValue('0x02', 32) as `0x${string}`],
      packedSignatures: '0x',
      claims: [{
        entityId: ethers.zeroPadValue('0x2a', 32) as `0x${string}`, entityIndexes: [0n, 1n], weights, threshold,
        boardChangeDelay: 0n, controlChangeDelay: 0n, dividendChangeDelay: 0n,
      }],
    }))).toBe(alone);
  });

  test('round-trips the canonical Solidity tuple including exact Board delays', () => {
    const encoded = encodeHankoEnvelope({
      placeholders: [ethers.zeroPadValue('0x1234', 32)],
      packedSignatures: packHankoSignatures([signature(0)]),
      claims: [{
        entityId: ethers.zeroPadValue('0x2a', 32),
        entityIndexes: [0n, 1n],
        weights: [3n, 5n],
        threshold: 5n,
        boardChangeDelay: 11n,
        controlChangeDelay: 12n,
        dividendChangeDelay: 13n,
      }],
    });

    const decoded = decodeHankoEnvelope(encoded);
    expect(encodeHankoEnvelope(decoded)).toBe(encoded);
    expect(decoded.claims[0]?.weights).toEqual([3n, 5n]);
    expect(decoded.claims[0]?.dividendChangeDelay).toBe(13n);
  });

  test('packs V bits canonically across the 8/9 signature boundary', () => {
    for (const count of [1, 8, 9]) {
      const signatures = Array.from({ length: count }, (_, index) => signature(index))
        .sort((left, right) => (
          ethers.recoverAddress(digest, ethers.hexlify(left)).toLowerCase()
            .localeCompare(ethers.recoverAddress(digest, ethers.hexlify(right)).toLowerCase())
        ));
      const packed = packHankoSignatures(signatures);
      expect(unpackHankoSignatures(packed).map(ethers.getBytes)).toEqual(signatures);
      expect(recoverHankoSignatures(digest, packed).map(entry => entry.signerEntityId.slice(-40)))
        .toEqual(signatures.map(entry =>
          ethers.recoverAddress(digest, ethers.hexlify(entry)).slice(2).toLowerCase()));
    }
  });

  test('rejects non-zero unused V bits and trailing ABI bytes', () => {
    expect(() => decodeHankoEnvelope('0x1')).toThrow('HANKO_ENVELOPE_HEX_INVALID');

    const packed = ethers.getBytes(packHankoSignatures([signature(0)]));
    packed[packed.length - 1] = packed[packed.length - 1]! | 0x80;
    expect(() => unpackHankoSignatures(ethers.hexlify(packed)))
      .toThrow('HANKO_PACKED_SIGNATURE_PADDING_NONZERO');

    const encoded = encodeHankoEnvelope({
      placeholders: [],
      packedSignatures: packHankoSignatures([signature(0)]),
      claims: [[1n]].map(() => ({
        entityId: ethers.zeroPadValue('0x2a', 32),
        entityIndexes: [0n],
        weights: [1n],
        threshold: 1n,
        boardChangeDelay: 0n,
        controlChangeDelay: 0n,
        dividendChangeDelay: 0n,
      })),
    });
    expect(() => decodeHankoEnvelope(`${encoded}00`)).toThrow('HANKO_ABI_NON_CANONICAL');
    // One Hanko has one text in both engines.
    for (const written of [`0x${encoded.slice(2).toUpperCase()}`, encoded.replace('0x', '0X')]) {
      expect(() => decodeHankoEnvelope(written)).toThrow('HANKO_ENVELOPE_HEX_INVALID');
    }
  });

  test('mirrors HankoVerifier entity and per-claim member caps before signing', () => {
    const baseClaim = {
      entityId: ethers.zeroPadValue('0x2a', 32),
      entityIndexes: [0n],
      weights: [1n],
      threshold: 1n,
      boardChangeDelay: 0n,
      controlChangeDelay: 0n,
      dividendChangeDelay: 0n,
    };
    expect(() => encodeHankoEnvelope({
      placeholders: Array.from(
        { length: 257 },
        (_, index) => ethers.toBeHex(index + 1, 32),
      ),
      packedSignatures: packHankoSignatures([signature(0)]),
      claims: [baseClaim],
    })).toThrow('HANKO_PROOF_TOO_LARGE');

    expect(() => encodeHankoEnvelope({
      placeholders: [],
      packedSignatures: packHankoSignatures([signature(0)]),
      claims: [{
        ...baseClaim,
        entityIndexes: Array.from({ length: 257 }, () => 0n),
        weights: Array.from({ length: 257 }, () => 1n),
      }],
    })).toThrow('HANKO_CLAIM_SHAPE_INVALID:0');
  });
});
