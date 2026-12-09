import { expect, test } from 'bun:test';

import {
  buildHashLadderProof,
  decodeHashLadderBinary,
  HASHLADDER_MAX_FILL_RATIO,
  revealHashLadder,
  verifyHashLadderBinary,
} from '../../../protocol/htlc/hash-ladder';

const ZERO_REVEALS_HEX = '00'.repeat(128);

test('decodeHashLadderBinary rejects non-hex fillRatio prefixes accepted by parseInt', () => {
  expect(() => decodeHashLadderBinary(`0x12zz${ZERO_REVEALS_HEX}`)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
  expect(() => decodeHashLadderBinary(`0x+123${ZERO_REVEALS_HEX}`)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
  expect(() => decodeHashLadderBinary(`0x 123${ZERO_REVEALS_HEX}`)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
});

test('decodeHashLadderBinary rejects non-string runtime inputs instead of coercing to 0x', () => {
  expect(() => decodeHashLadderBinary(null as unknown as string)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
  expect(() => decodeHashLadderBinary(false as unknown as string)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
  expect(() => decodeHashLadderBinary(0 as unknown as string)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
  expect(() => decodeHashLadderBinary({ toString: () => '0x' } as unknown as string)).toThrow('HASHLADDER_BINARY_INVALID_HEX');
});

test('decodeHashLadderBinary accepts undefined, empty, and 0x as zero fillRatio', () => {
  expect(decodeHashLadderBinary(undefined)).toEqual({ fillRatio: 0 });
  expect(decodeHashLadderBinary('')).toEqual({ fillRatio: 0 });
  expect(decodeHashLadderBinary('0x')).toEqual({ fillRatio: 0 });
});

test('decodeHashLadderBinary and verifyHashLadderBinary round-trip valid partial and full reveals', () => {
  const proof = buildHashLadderProof('test-seed-hash-ladder-decode');
  const partial = revealHashLadder(proof, 0x1234);
  const decodedPartial = verifyHashLadderBinary(proof, partial.binary);
  expect(decodedPartial.fillRatio).toBe(0x1234);
  expect(decodedPartial.reveals?.length).toBe(4);

  const full = revealHashLadder(proof, HASHLADDER_MAX_FILL_RATIO);
  const decodedFull = verifyHashLadderBinary(proof, full.binary);
  expect(decodedFull.fillRatio).toBe(HASHLADDER_MAX_FILL_RATIO);
  expect(decodedFull.fullSecret).toBe(proof.fullSecret);
});
