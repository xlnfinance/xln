import { heapSize } from 'bun:jsc';
import { expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { sealCommittedAccountValue } from '../../account/state/commitment/value-seal';
import { getEntityFrameTxByteBudgetError } from '../../entity/consensus/frame';
import { decodeHankoEnvelope, encodeHankoEnvelope, packHankoSignatures, recoverHankoSignatures } from '../../hanko/codec';
import { HTLC_OPAQUE_CIPHERTEXT_VERSION, primeDecryptedOpaqueHtlcLayer } from '../../protocol/htlc/multi-recipient';
import { txFingerprint } from '../../protocol/state/tx-multiset';
import { MEMO_GENERATION_BYTES, RecencyMemo } from '../../support/collections/recency-memo';
import type { EntityTx } from '../../types/entity-tx';
import { makeAccount } from '../helpers/cross-j';

const id = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;
const heapMiB = (): number => {
  Bun.gc(true);
  return heapSize() / 1024 / 1024;
};
const ZERO = `0x${'00'.repeat(32)}` as const;
/** Two generations, and half as much again because an entry is weighed by an estimate. */
const LIMIT_MIB = 3 * MEMO_GENERATION_BYTES / 1024 / 1024;
const text = (seed: number, length: number): string => id(seed).slice(2).repeat(Math.ceil(length / 64)).slice(0, length);

const grownBy = (count: number, use: (index: number) => void): number => {
  const before = heapMiB();
  for (let index = 1; index <= count; index += 1) use(index);
  return heapMiB() - before;
};

test('a memo with a byte limit drops its oldest generation by bytes, and keeps an entry that is asked for', () => {
  const memo = new RecencyMemo<string, string>(1_000, 100_000);
  memo.set('kept', 'value');
  for (let index = 0; index < 100; index += 1) {
    memo.set(`entry ${index}`, text(index, 10_000));
    expect(memo.get('kept')).toBe('value');
  }
  expect(memo.size).toBeLessThanOrEqual(20);
  expect(memo.get('entry 99')).toBe(text(99, 10_000));
  expect(memo.get('entry 1')).toBeUndefined();
});

test('large Account transactions do not fill the fingerprint memo by their number', () => {
  expect(grownBy(12_000, index => {
    txFingerprint({ type: 'htlc_lock', data: { lockId: id(index), envelope: text(index, 8_000) } });
  })).toBeLessThanOrEqual(LIMIT_MIB);
});

test('large Entity transactions do not fill the memo of their frame bytes by their number', () => {
  expect(grownBy(12_000, index => {
    getEntityFrameTxByteBudgetError([{ type: 'chat', data: { from: id(index), message: text(index, 8_000) } } as EntityTx]);
  })).toBeLessThanOrEqual(2 * LIMIT_MIB);
});

test('large Hankos do not fill the memo of decoded envelopes by their number', () => {
  expect(grownBy(12_000, index => {
    decodeHankoEnvelope(encodeHankoEnvelope({
      placeholders: Array.from({ length: 40 }, (_, part): `0x${string}` => `0x${id(index * 100 + part).slice(2)}`),
      packedSignatures: '0x',
      claims: [{
        entityId: ZERO, entityIndexes: [0n], weights: [1n], threshold: 1n,
        boardChangeDelay: 0n, controlChangeDelay: 0n, dividendChangeDelay: 0n,
      }],
    }));
  })).toBeLessThanOrEqual(LIMIT_MIB);
});

test('large payment layers do not fill the memo of decrypted layers by their number', () => {
  expect(grownBy(12_000, index => {
    primeDecryptedOpaqueHtlcLayer({ version: HTLC_OPAQUE_CIPHERTEXT_VERSION, ciphertext: text(index, 4_000) }, id(1), id(2), new Uint8Array(4_000));
  })).toBeLessThanOrEqual(LIMIT_MIB);
});

test('a recovered signature takes less than a kilobyte', () => {
  const signed = new ethers.SigningKey(id(1)).sign(id(1));
  const packed = packHankoSignatures([ethers.getBytes(ethers.concat([signed.r, signed.s, ethers.toBeHex(signed.v, 1)]))]);
  const count = 4_000;
  const grown = grownBy(count, index => { recoverHankoSignatures(id(index), packed); });
  expect(grown * 1024 / count).toBeLessThan(1);
});

test('Accounts that newer ones replaced do not fill the memo of sealed values', () => {
  expect(grownBy(12_000, index => { sealCommittedAccountValue(makeAccount(id(1), id(index + 1))); })).toBeLessThanOrEqual(LIMIT_MIB);
});
