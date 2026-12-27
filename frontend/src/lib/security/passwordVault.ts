/**
 * Password-encrypted local wallet cache for fast daily unlock on a trusted device.
 *
 * Uses memory-hard Argon2id (64 MiB, t=3, p=1, NFKD-normalized UTF-8) + AES-256-GCM.
 *
 * WHY THIS IS SAVED AUTOMATICALLY FOR BRAINVAULT (owner design decision):
 * - Threat-model boundary: the public wallet address is visible to the entire world, so
 *   full BrainVault Argon2id shards (e.g. 10,000 × 256 MiB) protect against global/on-chain
 *   offline cracking of the public address.
 * - By contrast, `localStorage` lives ONLY on the user's own trusted device. Caching the
 *   derived seed under Argon2id (64 MiB, t=3) lets the owner unlock daily in <1s instead of
 *   re-running minutes of shards on every page reload, while staying far stronger than PBKDF2.
 * - Passkeys / WebAuthn PRF are intentionally NOT used: they couple sovereign keys to
 *   centralized platform providers (iCloud Keychain, Google Password Manager, vendor TPMs).
 * - Future PQ note: when XLN adds PQ signing derived from BrainVault `root`, this local
 *   record can store `root` (or derived PQ seeds) alongside the mnemonic under the same AEAD.
 */
import {
  ARGON2_HASH_BYTES,
  ARGON2_ITERATIONS,
  ARGON2_MEMORY_KIB,
  ARGON2_PARALLELISM,
  type PasswordKeyRequest,
} from './passwordVaultParams';

const PREFIX = 'xln-password-vault:';
const VERSION = 2;

type PasswordVaultRecord = {
  version: typeof VERSION;
  kdf: 'argon2id';
  m: number;
  t: number;
  p: number;
  salt: string;
  iv: string;
  ciphertext: string;
};

const encode = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const decode = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const identity = (id: string): string => id.trim().toLowerCase();
const aad = (id: string, m: number, t: number, p: number): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(`${PREFIX}${identity(id)}:${VERSION}:argon2id:${m}:${t}:${p}`);

// The wallet page prohibits dynamic code compilation. Load the Argon2id
// WebAssembly in a dedicated same-origin worker, under the existing CSP.
const keyFor = async (password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> => {
  const worker = new Worker(new URL('./passwordVault.worker.ts', import.meta.url), { type: 'module' });
  const bytes = new TextEncoder().encode(password.normalize('NFKD'));
  let keyMaterial: Uint8Array<ArrayBuffer> | undefined;
  try {
    keyMaterial = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data instanceof Uint8Array && data.buffer instanceof ArrayBuffer && data.length === ARGON2_HASH_BYTES) {
          resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } else {
          reject(new Error(data === 'PASSWORD_VAULT_DERIVATION_FAILED' ? data : 'PASSWORD_VAULT_RESULT_INVALID'));
        }
      };
      worker.onerror = () => reject(new Error('PASSWORD_VAULT_WORKER_FAILED'));
      worker.onmessageerror = () => reject(new Error('PASSWORD_VAULT_MESSAGE_FAILED'));
      worker.postMessage({ password: bytes, salt } satisfies PasswordKeyRequest, [bytes.buffer]);
    });
    return await crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
  } finally {
    worker.terminate();
    if (bytes.byteLength) bytes.fill(0);
    keyMaterial?.fill(0);
  }
};

export const hasPasswordVault = (id: string): boolean => localStorage.getItem(PREFIX + identity(id)) !== null;

export async function encryptPasswordVault(id: string, seed: string, password: string): Promise<string> {
  if (!password.length) throw new Error('Password is required.');
  if (!seed.trim() || !identity(id)) throw new Error('Wallet is not unlocked.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFor(password, salt);
  const plaintext = new TextEncoder().encode(seed);
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad(id, ARGON2_MEMORY_KIB, ARGON2_ITERATIONS, ARGON2_PARALLELISM) },
      key,
      plaintext,
    );
    const record: PasswordVaultRecord = {
      version: VERSION,
      kdf: 'argon2id',
      m: ARGON2_MEMORY_KIB,
      t: ARGON2_ITERATIONS,
      p: ARGON2_PARALLELISM,
      salt: encode(salt),
      iv: encode(iv),
      ciphertext: encode(new Uint8Array(ciphertext)),
    };
    return JSON.stringify(record);
  } finally {
    plaintext.fill(0);
  }
}

const UNLOCK_FAILED = 'Incorrect password or damaged wallet.';

export async function decryptPasswordVault(id: string, raw: string, password: string): Promise<string> {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') throw new Error('Invalid encrypted wallet.');
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(',') !== 'ciphertext,iv,kdf,m,p,salt,t,version' ||
    record['version'] !== VERSION ||
    record['kdf'] !== 'argon2id' ||
    record['m'] !== ARGON2_MEMORY_KIB ||
    record['t'] !== ARGON2_ITERATIONS ||
    record['p'] !== ARGON2_PARALLELISM ||
    typeof record['salt'] !== 'string' ||
    typeof record['iv'] !== 'string' ||
    typeof record['ciphertext'] !== 'string'
  ) {
    throw new Error('Unsupported encrypted wallet format.');
  }
  const salt = decode(record['salt']),
    iv = decode(record['iv']),
    ciphertext = decode(record['ciphertext']);
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17) throw new Error('Invalid encrypted wallet.');
  if (!password.length) throw new Error(UNLOCK_FAILED);
  const key = await keyFor(password, salt);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad(id, ARGON2_MEMORY_KIB, ARGON2_ITERATIONS, ARGON2_PARALLELISM) },
      key,
      ciphertext,
    );
  } catch {
    throw new Error(UNLOCK_FAILED);
  }
  const bytes = new Uint8Array(plaintext);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

export function commitEncryptedPasswordVault(
  id: string,
  encrypted: string,
  canCommit?: () => boolean,
): void {
  if (!identity(id) || !encrypted) throw new Error('Invalid encrypted wallet.');
  if (canCommit && !canCommit()) throw new Error('WALLET_OPEN_IN_OTHER_TAB');
  localStorage.setItem(PREFIX + identity(id), encrypted);
}

export async function savePasswordVault(
  id: string,
  seed: string,
  password: string,
  canCommit?: () => boolean,
): Promise<void> {
  const encrypted = await encryptPasswordVault(id, seed, password);
  commitEncryptedPasswordVault(id, encrypted, canCommit);
}

export async function unlockPasswordVault(id: string, password: string): Promise<string> {
  const raw = localStorage.getItem(PREFIX + identity(id));
  if (!raw) throw new Error('Restore this wallet once to set a local password.');
  return decryptPasswordVault(id, raw, password);
}

export const removePasswordVault = (id: string): void => localStorage.removeItem(PREFIX + identity(id));
