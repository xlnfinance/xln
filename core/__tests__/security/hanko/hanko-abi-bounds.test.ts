import { expect, test } from 'bun:test';

import { decodeHankoAbi, encodeHankoAbi } from '../../../hanko/abi';

const validEmpty = encodeHankoAbi([[], '0x', [], []]);

test('decodeHankoAbi round-trips a valid empty envelope', () => {
  expect(decodeHankoAbi(validEmpty)).toEqual([[], '0x', [], []]);
});

test('decodeHankoAbi rejects missing 0x prefix or odd-length hex with HANKO_ABI_HEX_INVALID', () => {
  expect(() => decodeHankoAbi(validEmpty.slice(2))).toThrow('HANKO_ABI_HEX_INVALID');
  expect(() => decodeHankoAbi(`${validEmpty}a`)).toThrow('HANKO_ABI_HEX_INVALID');
});

test('decodeHankoAbi rejects non-hex uint words with HANKO_ABI_WORD_INVALID instead of SyntaxError', () => {
  // Replace first word (tuple offset) with invalid hex characters
  const corrupted = `0x${'z'.repeat(64)}${validEmpty.slice(66)}`;
  expect(() => decodeHankoAbi(corrupted)).toThrow('HANKO_ABI_WORD_INVALID');
});

test('decodeHankoAbi rejects non-hex bytes payload with HANKO_ABI_BYTES_INVALID', () => {
  const withPacked = encodeHankoAbi([[], '0xdeadbeef', [], []]);
  const corrupted = withPacked.replace('deadbeef', 'deadzzzz');
  expect(() => decodeHankoAbi(corrupted)).toThrow('HANKO_ABI_BYTES_INVALID');
});

test('decodeHankoAbi rejects impossible element counts exceeding remaining word capacity before allocating', () => {
  // Valid 9-word envelope (288 bytes). Set placeholderCount = 200 (<= 288 bytes, passes byte-size check,
  // but 200 * 32 = 6400 bytes far exceeds the 288-byte buffer).
  const wordIndex = 5; // placeholdersAt = 128 + 32 = 160 -> word 5
  const start = 2 + wordIndex * 64;
  const countWord = (200).toString(16).padStart(64, '0');
  const mutated = validEmpty.slice(0, start) + countWord + validEmpty.slice(start + 64);
  expect(() => decodeHankoAbi(mutated)).toThrow('HANKO_ABI_OUT_OF_BOUNDS');
});
