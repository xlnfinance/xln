/**
 * Canonical BrainVault V1 work presets shared across CLI, React, Svelte, iOS, and Node.
 *
 * Levels select exact shard counts; they never replace or renumber the frozen
 * V1 factor committed into every root. Exact and legacy recovery remain
 * supported through explicit shard counts and factor 1..9 respectively.
 */

export type BrainVaultWorkPreset = Readonly<{
  level: number;
  id: 'test' | 'unsafe' | 'quick' | 'standard' | 'hard' | 'million';
  label: string;
  shardCount: number;
  factor: number;
  doNotFund: boolean;
}>;

export const BRAINVAULT_WORK_PRESETS: readonly BrainVaultWorkPreset[] = Object.freeze([
  Object.freeze({ level: 1, id: 'test', label: 'Test', shardCount: 1, factor: 1, doNotFund: true }),
  Object.freeze({ level: 2, id: 'unsafe', label: 'Unsafe', shardCount: 100, factor: 3, doNotFund: true }),
  Object.freeze({ level: 3, id: 'quick', label: 'Quick', shardCount: 1_000, factor: 4, doNotFund: false }),
  Object.freeze({ level: 4, id: 'standard', label: 'Standard', shardCount: 10_000, factor: 5, doNotFund: false }),
  Object.freeze({ level: 5, id: 'hard', label: 'Hard', shardCount: 100_000, factor: 6, doNotFund: false }),
  Object.freeze({ level: 6, id: 'million', label: 'Maximum', shardCount: 1_000_000, factor: 7, doNotFund: false }),
]);

export const BRAINVAULT_LEVEL_SHARDS = Object.freeze([
  1,
  100,
  1_000,
  10_000,
  100_000,
  1_000_000,
] as const);

export const BRAINVAULT_DEFAULT_LEVEL = 4;
export const BRAINVAULT_DEFAULT_SHARDS = 10_000;
/** Quick is enough where the money is worthless; every other network starts at the default. */
export const BRAINVAULT_TEST_NETWORK_SHARDS = 1_000;
export const BRAINVAULT_MIN_FUNDED_SHARDS = 1_000;
export const BRAINVAULT_PRIMARY_LEVELS = Object.freeze([4, 5, 6] as const);
export const BRAINVAULT_LEVEL_NAMES = Object.freeze([
  'test',
  'unsafe',
  'quick',
  'standard',
  'hard',
  'million',
] as const);

export function getShardCountForLevel(level: number): number {
  if (!Number.isSafeInteger(level) || level < 1 || level > BRAINVAULT_LEVEL_SHARDS.length) {
    throw new Error(`BRAINVAULT_LEVEL_INVALID:${level}`);
  }
  return BRAINVAULT_LEVEL_SHARDS[level - 1]!;
}
