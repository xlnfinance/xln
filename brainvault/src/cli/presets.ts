/** Re-export canonical BrainVault V1 work presets from core so CLI and wallets never drift. */
export {
  BRAINVAULT_DEFAULT_LEVEL,
  BRAINVAULT_DEFAULT_SHARDS,
  BRAINVAULT_LEVEL_NAMES,
  BRAINVAULT_LEVEL_SHARDS,
  BRAINVAULT_MIN_FUNDED_SHARDS,
  BRAINVAULT_PRIMARY_LEVELS,
  BRAINVAULT_WORK_PRESETS,
  getShardCountForLevel,
  type BrainVaultWorkPreset,
} from '../core/presets.ts';
