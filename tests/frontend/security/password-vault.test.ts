import { expect, test } from 'bun:test';
import { encryptPasswordVault, decryptPasswordVault } from '../../../frontend/src/lib/security/passwordVault';

const password = 'explicit-local-device-password';
const seed = 'local-wallet-secret-test-vector';

test('password vault roundtrips with Argon2id v2 and randomizes encryption without storing the seed', async () => {
  const first = await encryptPasswordVault('wallet-1', seed, password);
  const second = await encryptPasswordVault('wallet-1', seed, password);
  expect(first).not.toBe(second);
  expect(first).not.toContain(seed);
  const parsed = JSON.parse(first) as Record<string, unknown>;
  expect(parsed).toMatchObject({
    version: 2,
    kdf: 'argon2id',
    m: 65_536,
    t: 3,
    p: 1,
  });
  expect(await decryptPasswordVault('wallet-1', first, password)).toBe(seed);
}, 30_000);

test('the worker decrypts an unchanged v2 wallet written before worker isolation', async () => {
  const record =
    '{"version":2,"kdf":"argon2id","m":65536,"t":3,"p":1,"salt":"S3xBjWeNuBcLmoFWVtm1DA==","iv":"1PWVfk5v5Nkfi4j3","ciphertext":"/fFWRZa50HCjG3JUa1KWlXV0hTp8g3KM0UurXhE/+KPmYwlJwrT5g/CgoZ2hLkU="}';
  expect(await decryptPasswordVault('wallet-1', record, password)).toBe(seed);
}, 30_000);

test('password vault normalizes Unicode passwords with NFKD', async () => {
  const nfc = 'caf\u00e9-wallet-pw';
  const nfd = 'cafe\u0301-wallet-pw';
  const encrypted = await encryptPasswordVault('wallet-nfkd', seed, nfc);
  expect(await decryptPasswordVault('wallet-nfkd', encrypted, nfd)).toBe(seed);
}, 30_000);

test('password vault rejects wrong passwords, another wallet, tampered ciphertext, and tampered KDF params', async () => {
  const raw = await encryptPasswordVault('wallet-1', seed, password);
  for (const incorrect of ['', 'wrong-password']) {
    await expect(decryptPasswordVault('wallet-1', raw, incorrect)).rejects.toThrow('Incorrect password or damaged wallet.');
  }
  await expect(decryptPasswordVault('wallet-2', raw, password)).rejects.toThrow();
  const record = JSON.parse(raw) as Record<string, unknown>;
  const ct = String(record['ciphertext']);
  await expect(
    decryptPasswordVault('wallet-1', JSON.stringify({ ...record, ciphertext: (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1) }), password),
  ).rejects.toThrow();
  await expect(
    decryptPasswordVault('wallet-1', JSON.stringify({ ...record, m: 1024 }), password),
  ).rejects.toThrow('Unsupported encrypted wallet format');
}, 30_000);

test('password vault rejects retired PBKDF2 v1, unknown versions, and empty passwords', async () => {
  const retiredPbkdf2V1 = JSON.stringify({
    version: 1,
    salt: btoa('0123456789abcdef'),
    iv: btoa('0123456789ab'),
    ciphertext: btoa('0123456789abcdef0123'),
  });
  await expect(decryptPasswordVault('wallet-1', retiredPbkdf2V1, password)).rejects.toThrow('Unsupported encrypted wallet format');
  await expect(decryptPasswordVault('wallet-1', '{"version":3}', password)).rejects.toThrow();
  await expect(encryptPasswordVault('wallet-1', seed, '')).rejects.toThrow();
});
