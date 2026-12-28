import { describe, expect, test } from 'bun:test';
import { HDNodeWallet, getBytes, getIndexedAccountPath } from 'ethers';
import {
  clearSignerKeys,
  deriveSignerAddressSync,
  deriveSignerKeySync,
  getCachedSignerPrivateKey,
  getSignerPrivateKey,
  getSignerPrivateKeyIfAvailable,
  prewarmSignerLabels,
  registerSignerKey,
  signDigest,
} from '../../../account/crypto';
import { createEmptyEnv, prewarmRuntimeSignerCache } from '../../../runtime';

const SIGNER_INDEX_VECTORS = `${import.meta.dir}/signer-index-vectors.txt`;
const SIGNER_INDEX_VECTOR_SEED = 'signer-index-boundary-seed';

describe('signer cache prewarm', () => {
  test('batch prewarm preserves every canonical HD path across a partially warm vault', () => {
    const seed = 'test test test test test test test test test test test junk';
    clearSignerKeys(seed);
    try {
      const first = prewarmRuntimeSignerCache(seed, 3);
      const retained = first.map(id => getCachedSignerPrivateKey(seed, id));
      const all = prewarmRuntimeSignerCache(seed, 20);
      for (let index = 0; index < all.length; index++) {
        const expected = HDNodeWallet.fromPhrase(seed, undefined, getIndexedAccountPath(index));
        expect(all[index]).toBe(expected.address.toLowerCase());
        expect(getCachedSignerPrivateKey(seed, all[index]!)).toEqual(getBytes(expected.privateKey));
        if (index < retained.length) expect(getCachedSignerPrivateKey(seed, all[index]!)).toBe(retained[index]);
      }
    } finally {
      clearSignerKeys(seed);
    }
  });
  test('repeated recovery prewarm reuses only the owning vault cache and clear revokes it', () => {
    const seed = 'recovery-prewarm-owner';
    const other = 'recovery-prewarm-other';
    clearSignerKeys(seed);
    clearSignerKeys(other);
    try {
      const ids = prewarmRuntimeSignerCache(seed, 2);
      const keys = ids.map(id => getCachedSignerPrivateKey(seed, id));
      const expectedKeys = keys.map(key => new Uint8Array(key!));
      expect(prewarmRuntimeSignerCache(seed, 2)).toEqual(ids);
      for (const [index, id] of ids.entries()) {
        expect(getCachedSignerPrivateKey(seed, id)).toBe(keys[index]);
        expect(getCachedSignerPrivateKey(seed, id)).toEqual(deriveSignerKeySync(seed, String(index + 1)));
        expect(getCachedSignerPrivateKey(other, id)).toBeNull();
      }
      clearSignerKeys(seed);
      expect(keys.every(key => key!.every(byte => byte === 0))).toBe(true);
      expect(ids.map(id => getCachedSignerPrivateKey(seed, id))).toEqual([null, null]);
      expect(prewarmRuntimeSignerCache(seed, 2)).toEqual(ids);
      expect(getCachedSignerPrivateKey(seed, ids[0]!)).toEqual(expectedKeys[0]);
      expect(getCachedSignerPrivateKey(seed, ids[0]!)).not.toBe(keys[0]);
    } finally {
      clearSignerKeys(seed);
      clearSignerKeys(other);
    }
  });

  test('matches the shared strict signer-index boundary vectors', async () => {
    const rows = (await Bun.file(SIGNER_INDEX_VECTORS).text())
      .split('\n')
      .filter(line => line && !line.startsWith('#'));
    for (const row of rows) {
      const [signerId, expected] = row.split('|');
      if (!signerId || !expected) throw new Error(`SIGNER_INDEX_VECTOR_INVALID:${row}`);
      if (expected === 'SIGNER_INDEX_INVALID') {
        expect(() => deriveSignerKeySync(SIGNER_INDEX_VECTOR_SEED, signerId)).toThrow(expected);
        continue;
      }
      expect(Buffer.from(deriveSignerKeySync(SIGNER_INDEX_VECTOR_SEED, signerId)).toString('hex')).toBe(expected);
    }
  });

  test('creates deterministic signer keys synchronously with the runtime RuntimeReplica', () => {
    const seed = 'runtime-creation-signers-ready';
    clearSignerKeys(seed);
    try {
      const env = createEmptyEnv(seed);
      const first = deriveSignerAddressSync(seed, '1').toLowerCase();
      const twentieth = deriveSignerAddressSync(seed, '20').toLowerCase();
      expect(env.runtimeId).toBe(first);
      expect(getCachedSignerPrivateKey(seed, first)).toEqual(deriveSignerKeySync(seed, '1'));
      expect(getCachedSignerPrivateKey(seed, twentieth)).toEqual(deriveSignerKeySync(seed, '20'));
    } finally {
      clearSignerKeys(seed);
    }
  });

  test('allows an ephemeral Runtime to prewarm only its active numeric signer', () => {
    const seed = 'runtime-creation-single-signer';
    clearSignerKeys(seed);
    try {
      const env = createEmptyEnv(seed, 1);
      const first = deriveSignerAddressSync(seed, '1').toLowerCase();
      const second = deriveSignerAddressSync(seed, '2').toLowerCase();
      expect(env.runtimeId).toBe(first);
      expect(getCachedSignerPrivateKey(seed, first)).toEqual(deriveSignerKeySync(seed, '1'));
      expect(getCachedSignerPrivateKey(seed, second)).toBeNull();
      expect(getSignerPrivateKey(env, '2')).toEqual(deriveSignerKeySync(seed, '2'));
    } finally {
      clearSignerKeys(seed);
    }
  });

  test('registers deterministic label-derived EOA signers for restored runtime signing', () => {
    const seed = 'signer-prewarm-restore-seed';
    const labels = ['hub-1', 'hub-1', 'hub-1:Tron (local anvil)'];
    const expected = [
      deriveSignerAddressSync(seed, labels[0]!).toLowerCase(),
      deriveSignerAddressSync(seed, labels[2]!).toLowerCase(),
    ];

    expect(prewarmSignerLabels(seed, labels)).toEqual(expected);

    const digest = `0x${'11'.repeat(32)}`;
    for (const signerId of expected) {
      expect(signDigest(seed, signerId, digest)).toMatch(/^0x[0-9a-f]+$/);
    }
  });

  test('keeps numeric signer derivation scoped to the runtime seed', () => {
    const signerId = '2';
    const firstSeed = 'numeric-cache-runtime-a';
    const secondSeed = 'numeric-cache-runtime-b';
    clearSignerKeys(firstSeed);
    clearSignerKeys(secondSeed);
    try {
      expect(() => registerSignerKey(firstSeed, signerId, deriveSignerKeySync(firstSeed, signerId))).toThrow(
        'NUMERIC_SIGNER_REGISTRATION_FORBIDDEN',
      );
      expect(() => getCachedSignerPrivateKey(firstSeed, signerId)).toThrow('NUMERIC_SIGNER_CACHE_LOOKUP_FORBIDDEN');
      const secondPrivateKey = getSignerPrivateKey({ runtimeSeed: secondSeed }, signerId);
      expect(Buffer.from(secondPrivateKey).toString('hex')).toBe(
        Buffer.from(deriveSignerKeySync(secondSeed, signerId)).toString('hex'),
      );
      expect(Buffer.from(secondPrivateKey).toString('hex')).not.toBe(
        Buffer.from(deriveSignerKeySync(firstSeed, signerId)).toString('hex'),
      );
    } finally {
      clearSignerKeys(firstSeed);
      clearSignerKeys(secondSeed);
    }
  });

  test('makes an inherited EOA available to restore through its runtime seed scope', () => {
    const runtimeSeed = 'startup-signer-restore-runtime';
    const signerSeed = 'startup-signer-external-vault';
    const privateKey = deriveSignerKeySync(signerSeed, 'custody-validator');
    const signerId = deriveSignerAddressSync(signerSeed, 'custody-validator').toLowerCase();
    clearSignerKeys(runtimeSeed);
    try {
      registerSignerKey(runtimeSeed, signerId, privateKey);
      expect(Buffer.from(getSignerPrivateKey({ runtimeSeed }, signerId)).toString('hex')).toBe(
        Buffer.from(privateKey).toString('hex'),
      );
    } finally {
      clearSignerKeys(runtimeSeed);
    }
  });

  test('typed signer lookup distinguishes a missing EOA from corrupted identity', () => {
    const runtimeSeed = 'typed-signer-lookup';
    expect(getSignerPrivateKeyIfAvailable({ runtimeSeed }, '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBeNull();
    expect(() => getSignerPrivateKeyIfAvailable({ runtimeSeed }, 'malformed-signer')).toThrow('UNSUPPORTED_SIGNER_ID');
    expect(() => getSignerPrivateKeyIfAvailable({}, '1')).toThrow('CRYPTO_DETERMINISM_VIOLATION');
  });

  test('fails loud when runtime signer-cache prewarm cannot complete', () => {
    expect(() => prewarmRuntimeSignerCache('prewarm-fail-fast-seed', 0)).toThrow(
      'SIGNER_CACHE_PREWARM_COUNT_INVALID:0',
    );
  });
});
