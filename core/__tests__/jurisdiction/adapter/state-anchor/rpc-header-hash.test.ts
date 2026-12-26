import { expect, test } from 'bun:test';

import {
  jurisdictionHeaderHash,
  verifyLatestHeaderAnchor,
} from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';

const SEPOLIA = 11_155_111;

test('a header that Sepolia really produced hashes to its block, and every fork field counts', async () => {
  const header = await Bun.file(new URL('../../../fixtures/jurisdiction/sepolia-header.json', import.meta.url)).json();
  expect(jurisdictionHeaderHash(header, SEPOLIA)).toBe(header.hash);
  expect(jurisdictionHeaderHash({ ...header, slotNumber: '0x1' }, SEPOLIA)).not.toBe(header.hash);
  expect(jurisdictionHeaderHash({ ...header, slotNumber: undefined }, SEPOLIA)).not.toBe(header.hash);
  expect(() => jurisdictionHeaderHash({ ...header, blockAccessListHash: undefined }, SEPOLIA))
    .toThrow('FORK_FIELDS_NOT_CONTIGUOUS');
});

test('verifyLatestHeaderAnchor binds block number, hash, and stateRoot and rejects tampering', async () => {
  const header = await Bun.file(new URL('../../../fixtures/jurisdiction/sepolia-header.json', import.meta.url)).json();
  const anchor = verifyLatestHeaderAnchor(header, SEPOLIA);
  expect(anchor).toEqual({
    blockNumber: Number(BigInt(header.number)),
    blockHash: header.hash.toLowerCase(),
    stateRoot: header.stateRoot.toLowerCase(),
  });
  expect(() => verifyLatestHeaderAnchor({ ...header, stateRoot: `0x${'00'.repeat(32)}` }, SEPOLIA))
    .toThrow('STATE_ANCHOR_HEADER_HASH_MISMATCH');
  expect(() => verifyLatestHeaderAnchor({ ...header, number: 'not-hex' }, SEPOLIA))
    .toThrow('STATE_ANCHOR_HEADER_FIELD_INVALID');
});
