/**
 * BrainVault v1 - Memory-Hard Brain Wallet
 *
 * Problem: Traditional mnemonics require secure storage (paper/hardware wallet).
 * Solution: Derive wallet from memorable (name + passphrase + shard count).
 *
 * Algorithm: Argon2id (memory-hard) + BLAKE3 (fast hash)
 * - Each shard: 256 MiB Argon2id (forces attacker to use RAM, not just CPU)
 * - Parallelizable: phone sequential, workstation parallel
 * - Deterministic: same V1 semantic inputs = same wallet on every conforming implementation
 *
 * Security: every guess pays for every shard. Attackers can parallelize too,
 * but each concurrent shard needs another 256 MiB of RAM.
 *
 * FROZEN SPEC - DO NOT CHANGE PARAMETERS (breaks all existing wallets)
 */

import { blake3 } from '@noble/hashes/blake3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HDNodeWallet } from 'ethers';
import { BIP39_ENGLISH } from './bip39-english.ts';
import { hexToBytes } from './primitives/encoding.ts';
import {
  BRAINVAULT_PQ_SUITES,
  BRAINVAULT_V1,
  type BrainVaultPqSuite,
} from './primitives/spec.ts';

export { bytesToHex, hexToBytes } from './primitives/encoding.ts';
export { deriveShard, deriveShardWithParams } from './primitives/kdf.ts';
export type { BrainvaultKdfParams } from './primitives/kdf.ts';
export {
  BRAINVAULT_PQ_SUITES,
  BRAINVAULT_V1,
  BRAINVAULT_V1_CUSTOM_ALG_ID,
  BRAINVAULT_V1_SPEC_ID,
  createShardSalt,
  type BrainVaultPqSuite,
} from './primitives/spec.ts';
export {
  BRAINVAULT_DEFAULT_LEVEL,
  BRAINVAULT_DEFAULT_SHARDS,
  BRAINVAULT_TEST_NETWORK_SHARDS,
  BRAINVAULT_LEVEL_NAMES,
  BRAINVAULT_LEVEL_SHARDS,
  BRAINVAULT_MIN_FUNDED_SHARDS,
  BRAINVAULT_PRIMARY_LEVELS,
  BRAINVAULT_WORK_PRESETS,
  getShardCountForLevel,
  type BrainVaultWorkPreset,
} from './presets.ts';
export { combineShards, combineShardsWithParams, factorForShardCount, rootDomain, rootFingerprint } from './canonical.ts';

/**
 * Calculate number of shards for a frozen legacy factor.
 * New CLI creation uses explicit levels from presets.ts; this mapping remains
 * unchanged because factor is committed into every V1 root.
 * Formula: 10^(factor-1)
 *
 * Factor 1: 1 shard
 * Factor 2: 10 shards
 * Factor 3: 100 shards
 * Factor 4: 1,000 shards
 * Factor 5: 10,000 shards
 */
export function getShardCount(factor: number): number {
  if (
    !Number.isSafeInteger(factor)
    || factor < BRAINVAULT_V1.MIN_FACTOR
    || factor > BRAINVAULT_V1.MAX_FACTOR
  ) {
    throw new Error(`Factor must be ${BRAINVAULT_V1.MIN_FACTOR}-${BRAINVAULT_V1.MAX_FACTOR}`);
  }
  return Math.pow(10, factor - 1);
}

/**
 * Format milliseconds to human readable
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) {
    const mins = Math.floor(ms / 60000);
    const secs = Math.round((ms % 60000) / 1000);
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(ms / 3600000);
  const mins = Math.round((ms % 3600000) / 60000);
  return `${hours}h ${mins}m`;
}

/**
 * Validate inputs before derivation
 */
export function validateInputs(name: string, passphrase: string, factor: number): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (name.length < BRAINVAULT_V1.MIN_NAME_LENGTH) {
    errors.push(`Name must be at least ${BRAINVAULT_V1.MIN_NAME_LENGTH} characters`);
  }
  if (passphrase.length < BRAINVAULT_V1.MIN_PASSPHRASE_LENGTH) {
    errors.push(`Passphrase must be at least ${BRAINVAULT_V1.MIN_PASSPHRASE_LENGTH} characters`);
  }
  // WHY no upper cap on factor: protocol only requires factor >= 1 here; the actual
  // 4-byte U32BE bound is enforced on `shardCount` inside `createShardSalt()`.
  if (!Number.isSafeInteger(factor) || factor < BRAINVAULT_V1.MIN_FACTOR) {
    errors.push(`Factor must be at least ${BRAINVAULT_V1.MIN_FACTOR}`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * HKDF-like key derivation using BLAKE3
 */
export async function deriveKey(
  masterKey: Uint8Array,
  context: string,
  length: number = 32
): Promise<Uint8Array> {
  const contextBytes = new TextEncoder().encode(context);
  const input = new Uint8Array(masterKey.length + contextBytes.length);
  input.set(masterKey, 0);
  input.set(contextBytes, masterKey.length);

  try {
    // BLAKE3 can output variable length.
    return blake3(input, { dkLen: length });
  } finally {
    input.fill(0);
    contextBytes.fill(0);
  }
}

export type BrainVaultPqSeedOptions = Readonly<{
  suite: BrainVaultPqSuite;
  account?: number;
  epoch?: number;
}>;

/**
 * Derive one domain-separated post-quantum keygen seed directly from the frozen
 * 256-bit BrainVault V1 root using BLAKE3 derive_key mode.
 *
 * WHY AND HOW THIS WORKS:
 * - Output is raw keygen seed bytes (32B for ML-DSA xi, 64B for ML-KEM d||z,
 *   48/72/96B for SLH-DSA). Users NEVER print or back up PQ seeds separately:
 *   the same BrainVault name + passphrase + shards deterministically reproduce
 *   both the 24-word classical wallet and every PQ identity.
 * - Security boundary: PQ seeds derive from `root` (not `entropy24`), so exporting
 *   the 24-word BIP-39 wallet to a classical third-party wallet never leaks PQ
 *   identities. Future XLN PQ signing simply passes `root` into `derivePqSeed()`.
 */
export async function derivePqSeed(
  rootKey: Uint8Array,
  options: BrainVaultPqSeedOptions,
): Promise<Uint8Array> {
  if (!(rootKey instanceof Uint8Array) || rootKey.length !== 32) {
    throw new Error(`BRAINVAULT_ROOT_LENGTH_INVALID:${rootKey?.length ?? 'not-bytes'}`);
  }
  const suite = options?.suite;
  if (typeof suite !== 'string' || !Object.prototype.hasOwnProperty.call(BRAINVAULT_PQ_SUITES, suite)) {
    throw new Error(`BRAINVAULT_PQ_SUITE_INVALID:${String(suite)}`);
  }
  const account = options.account ?? 0;
  const epoch = options.epoch ?? 0;
  if (!Number.isSafeInteger(account) || account < 0 || account > 0xffff_ffff) {
    throw new Error(`BRAINVAULT_PQ_ACCOUNT_INVALID:${String(account)}`);
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > 0xffff_ffff) {
    throw new Error(`BRAINVAULT_PQ_EPOCH_INVALID:${String(epoch)}`);
  }
  const seedLength = BRAINVAULT_PQ_SUITES[suite];
  const context = new TextEncoder().encode(`brainvault/pq/v1.0|${suite}|len=${seedLength}`);
  const material = new Uint8Array(40);
  material.set(rootKey, 0);
  const view = new DataView(material.buffer);
  view.setUint32(32, account, false);
  view.setUint32(36, epoch, false);
  try {
    return blake3(material, { context, dkLen: seedLength });
  } finally {
    material.fill(0);
    context.fill(0);
  }
}

/**
 * Convert 256-bit entropy to the canonical 24-word BIP-39 mnemonic.
 * BrainVault enforces 256-bit (24-word) mnemonics only; effective security is
 * bounded by passphrase entropy, and classical secp256k1 addresses are not
 * post-quantum once a public key is revealed on chain.
 */
export async function entropyToMnemonic(entropy: Uint8Array): Promise<string> {
  if (entropy.length !== 32) {
    throw new Error(`BRAINVAULT_ENTROPY_LENGTH_INVALID:${entropy.length}`);
  }

  // Add checksum: SHA256 of entropy, take first entropy.length/32 bits
  const checksumHash = sha256(entropy);
  try {
    const checksumBits = bytesToBits(checksumHash).slice(0, entropy.length * 8 / 32);

    // Combine entropy bits + checksum bits
    const entropyBits = bytesToBits(entropy);
    const allBits = entropyBits + checksumBits;

    // Split into 11-bit chunks, each maps to a word
    const words: string[] = [];
    for (let i = 0; i < allBits.length; i += 11) {
      const chunk = allBits.slice(i, i + 11);
      const index = parseInt(chunk, 2);
      words.push(BIP39_ENGLISH[index]!);
    }

    return words.join(' ');
  } finally {
    checksumHash.fill(0);
  }
}

function requireEmptyBip39Passphrase(passphrase: string): void {
  // BrainVault's password is consumed by Argon2id before mnemonic creation.
  // Reusing it in BIP-39 would silently select a different, non-canonical
  // wallet that cannot be recovered by the frozen V1 instructions.
  if (passphrase !== '') {
    throw new Error('BRAINVAULT_BIP39_PASSPHRASE_FORBIDDEN');
  }
}

/** Derive the frozen V1 primary Ethereum address. */
export async function deriveEthereumAddress(
  mnemonic: string,
  passphrase: string = ''
): Promise<string> {
  return deriveEthereumAddressAtPath(mnemonic, "m/44'/60'/0'/0/0", passphrase);
}

/**
 * Derive Ethereum address at a specific derivation path
 */
async function deriveEthereumAddressAtPath(
  mnemonic: string,
  path: string,
  passphrase: string = ''
): Promise<string> {
  requireEmptyBip39Passphrase(passphrase);
  const wallet = HDNodeWallet.fromPhrase(mnemonic, passphrase, path);
  return wallet.address;
}

/**
 * Derive raw private key at a specific path (hex, 0x-prefixed).
 * Use carefully: exposing raw keys increases operational risk.
 */
export async function deriveEthereumPrivateKeyAtPath(
  mnemonic: string,
  path: string,
  passphrase: string = ''
): Promise<string> {
  requireEmptyBip39Passphrase(passphrase);
  const wallet = HDNodeWallet.fromPhrase(mnemonic, passphrase, path);
  return wallet.privateKey;
}

/**
 * Derive address matrix for wallet discovery UX.
 * - standard: m/44'/60'/0'/0/i
 * - ledgerLive: m/44'/60'/i'/0/0
 */
export async function deriveEthereumAddressMatrix(
  mnemonic: string,
  passphrase: string = '',
  count: number = 5
): Promise<{ standard: string[]; ledgerLive: string[] }> {
  requireEmptyBip39Passphrase(passphrase);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error('Address matrix count must be a positive integer');
  }

  const standard: string[] = [];
  const ledgerLive: string[] = [];

  for (let i = 0; i < count; i++) {
    const standardPath = `m/44'/60'/0'/0/${i}`;
    const ledgerLivePath = `m/44'/60'/${i}'/0/0`;
    standard.push(HDNodeWallet.fromPhrase(mnemonic, passphrase, standardPath).address);
    ledgerLive.push(HDNodeWallet.fromPhrase(mnemonic, passphrase, ledgerLivePath).address);
  }

  return { standard, ledgerLive };
}

const SITE_PASSWORD_LOWERS = 'abcdefghijklmnopqrstuvwxyz';
const SITE_PASSWORD_UPPERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SITE_PASSWORD_DIGITS = '0123456789';
const SITE_PASSWORD_SPECIALS = '!@#$%^&*()-_=+[]{}:,./?';
const SITE_PASSWORD_ALPHABET =
  SITE_PASSWORD_LOWERS + SITE_PASSWORD_UPPERS + SITE_PASSWORD_DIGITS + SITE_PASSWORD_SPECIALS;
const SITE_PASSWORD_REJECTION_LIMIT = Math.floor(256 / SITE_PASSWORD_ALPHABET.length) * SITE_PASSWORD_ALPHABET.length;
const SITE_PASSWORD_CONTROL = /\p{Cc}/u;

/**
 * Derive a deterministic, unbiased site-specific password from the 32-byte V1 root.
 * Uses BLAKE3 derive_key mode with explicit length, rotation counter, and
 * canonicalized domain, plus rejection sampling over uniform draws so there is
 * zero modulo bias, zero positional bias, and zero XOF prefix overlap across lengths.
 */
export async function deriveSitePassword(
  masterKeyInput: string | Uint8Array,
  domain: string,
  length: number = 20,
  counter: number = 0,
): Promise<string> {
  if (!Number.isSafeInteger(length) || length < 4 || length > 256) {
    throw new Error(`BRAINVAULT_SITE_PASSWORD_LENGTH_INVALID:${length}`);
  }
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffff_ffff) {
    throw new Error(`BRAINVAULT_SITE_PASSWORD_COUNTER_INVALID:${counter}`);
  }
  if (typeof domain !== 'string' || SITE_PASSWORD_CONTROL.test(domain)) {
    throw new Error('BRAINVAULT_SITE_PASSWORD_DOMAIN_INVALID');
  }
  const canonicalDomain = domain.trim().toLowerCase();
  if (canonicalDomain.length === 0) {
    throw new Error('BRAINVAULT_SITE_PASSWORD_DOMAIN_INVALID');
  }
  const masterKey = typeof masterKeyInput === 'string'
    ? hexToBytes(masterKeyInput)
    : new Uint8Array(masterKeyInput);
  if (masterKey.length !== 32) {
    masterKey.fill(0);
    throw new Error(`BRAINVAULT_ROOT_LENGTH_INVALID:${masterKey.length}`);
  }
  const context = new TextEncoder().encode(
    `brainvault/site-password/v1.0|len=${length}|counter=${counter}|domain=${canonicalDomain}`,
  );
  const material = new Uint8Array(36);
  material.set(masterKey, 0);
  const view = new DataView(material.buffer);
  const chunkLen = length * 2 + 32;
  try {
    for (let attempt = 0; attempt <= 0xffff_ffff; attempt += 1) {
      view.setUint32(32, attempt, false);
      const stream = blake3(material, { context, dkLen: chunkLen });
      try {
        const chars: string[] = [];
        let hasLower = false;
        let hasUpper = false;
        let hasDigit = false;
        let hasSpecial = false;
        for (let offset = 0; offset < stream.length && chars.length < length; offset += 1) {
          const byte = stream[offset]!;
          if (byte >= SITE_PASSWORD_REJECTION_LIMIT) continue;
          const index = byte % SITE_PASSWORD_ALPHABET.length;
          const ch = SITE_PASSWORD_ALPHABET[index]!;
          chars.push(ch);
          if (index < 26) hasLower = true;
          else if (index < 52) hasUpper = true;
          else if (index < 62) hasDigit = true;
          else hasSpecial = true;
        }
        if (chars.length === length && hasLower && hasUpper && hasDigit && hasSpecial) {
          return chars.join('');
        }
      } finally {
        stream.fill(0);
      }
    }
    throw new Error('BRAINVAULT_SITE_PASSWORD_GENERATION_FAILED');
  } finally {
    masterKey.fill(0);
    material.fill(0);
    context.fill(0);
  }
}
function bytesToBits(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(2).padStart(8, '0')).join('');
}
