import { BRAINVAULT_WORK_PRESETS } from '../../../../../brainvault/src/core/presets.ts';

export type FactorInfo = {
  id: string;
  factor: number;
  shards: number;
  tier: string;
  doNotFund: boolean;
};

/** Canonical BrainVault V1 presets (single source of truth shared with CLI and React UI). */
export const FACTOR_INFO: readonly FactorInfo[] = BRAINVAULT_WORK_PRESETS.map((preset) => ({
  id: preset.id,
  factor: preset.factor,
  shards: preset.shardCount,
  tier: preset.label,
  doNotFund: preset.doNotFund,
}));

export type WalletModeTradeoffs = {
  eyebrow: string;
  summary: string;
  benefits: readonly string[];
  costs: readonly string[];
  linkedCost?: Readonly<{
    text: string;
    href: string;
    linkText: string;
  }>;
};

export const WALLET_MODE_TRADEOFFS: Readonly<Record<'brainvault' | 'mnemonic', WalletModeTradeoffs>> = {
  brainvault: {
    eyebrow: 'Memory-backed recovery',
    summary: 'No separate recovery secret to record. Every passphrase guess pays the same Argon2 time and memory cost.',
    benefits: [
      'No secret paper, photo, or cloud backup to protect',
      'Each guess requires expensive time and memory work',
      'No separate recovery artifact to keep between uses',
    ],
    costs: [
      'The passphrase must be unique and non-obvious',
      'Exact name, passphrase, and work factor are required',
      'Recovery takes time and uses substantial device memory',
    ],
  },
  mnemonic: {
    eyebrow: 'Physical-backup recovery',
    summary: 'Strong randomness and instant recovery, exchanged for a secret that must remain hidden and available.',
    benefits: [
      'Correct implementations generate high-entropy seeds locally',
      'Fast recovery across standard compatible wallets',
    ],
    costs: [
      'The words must be recorded securely and never lost',
      'A photo, camera, visitor, or malware can copy them',
      'Anyone who obtains the words controls the wallet',
    ],
    linkedCost: {
      text: 'A faulty device or app RNG can make a generated seed guessable.',
      href: 'https://www.cryptotimes.io/2026/07/31/bitcoins-invisible-risk-coldcard-mk3-firmware-bug-leaves-btc-wallet-seeds-exposed-38m-drained/',
      linkText: 'Coldcard RNG incident',
    },
  },
};

export type BrainVaultWorkEstimate = {
  recoveryMs: number;
  totalMemoryWorkMb: number;
};

export const BRAINVAULT_SHARD_TIME_MIN_MS = 100;
export const BRAINVAULT_SHARD_TIME_MAX_MS = 86_400_000;

export function normalizeBrainVaultShardTimeSample(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(BRAINVAULT_SHARD_TIME_MAX_MS, Math.max(BRAINVAULT_SHARD_TIME_MIN_MS, value));
}

export function estimateBrainVaultWork(
  shardCount: number,
  shardMemoryMb: number,
  msPerShard: number,
  workers: number,
): BrainVaultWorkEstimate {
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) {
    throw new Error(`BRAINVAULT_SHARD_COUNT_INVALID:${shardCount}`);
  }
  if (!Number.isFinite(shardMemoryMb) || shardMemoryMb <= 0) {
    throw new Error(`BRAINVAULT_SHARD_MEMORY_INVALID:${shardMemoryMb}`);
  }
  if (!Number.isFinite(msPerShard) || msPerShard <= 0) {
    throw new Error(`BRAINVAULT_SHARD_TIME_INVALID:${msPerShard}`);
  }
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new Error(`BRAINVAULT_WORKER_COUNT_INVALID:${workers}`);
  }
  return {
    recoveryMs: Math.ceil(shardCount / workers) * msPerShard,
    totalMemoryWorkMb: shardCount * shardMemoryMb,
  };
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_UNBIASED_LIMIT = Math.floor(256 / BASE58.length) * BASE58.length; // 232 = 4 * 58

/** Unbiased rejection-sampled Base58 characters from caller-provided random bytes. */
export function generateBase58Secret(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    if (byte < BASE58_UNBIASED_LIMIT) out += BASE58[byte % BASE58.length]!;
  }
  return out;
}

/**
 * Generate an unbiased CSPRNG Base58 passphrase (12 chars ≈ 70.3 bits).
 * Intentionally 10–12 chars rather than 16+ so humans can type it comfortably;
 * BrainVault's memory-hard Argon2id shards provide the offline cracking defense.
 */
export function generateRandomBase58Secret(length = 12): string {
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new Error(`BRAINVAULT_SECRET_LENGTH_INVALID:${length}`);
  }
  let out = '';
  const chunk = new Uint8Array(Math.max(32, length * 2));
  try {
    while (out.length < length) {
      crypto.getRandomValues(chunk);
      for (const byte of chunk) {
        if (byte >= BASE58_UNBIASED_LIMIT) continue;
        out += BASE58[byte % BASE58.length]!;
        if (out.length === length) break;
      }
    }
    return out;
  } finally {
    chunk.fill(0);
  }
}

export function normalizeMnemonicPhrase(value: string): string {
  return String(value || '').trim().split(/\s+/).filter(Boolean).join(' ');
}

export function countMnemonicWords(value: string): number {
  const normalized = normalizeMnemonicPhrase(value);
  return normalized ? normalized.split(' ').length : 0;
}

export function hasSupportedMnemonicWordCount(value: string): boolean {
  const wordCount = countMnemonicWords(value);
  return wordCount === 12 || wordCount === 24;
}

export function formatRuntimeDurationRounded(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  const totalSeconds = Math.max(0, Math.ceil(safeMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function formatMemoryLabel(memoryMb: number): string {
  if (memoryMb >= 1024 * 1024 * 1024) return `${(memoryMb / (1024 * 1024 * 1024)).toFixed(1)} PB`;
  if (memoryMb >= 1024 * 1024) return `${(memoryMb / (1024 * 1024)).toFixed(1)} TB`;
  if (memoryMb >= 1024) return `${(memoryMb / 1024).toFixed(1)} GB`;
  return `${Math.floor(memoryMb)} MB`;
}
