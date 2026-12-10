import {
  FinancialDataCorruptionError,
  validateArray,
  validateObject,
} from '../../protocol/boundary/validation-primitives';
import type { ConsensusConfig } from '../types';

const validateShares = (
  value: unknown,
  context: string,
): Record<string, bigint> => {
  const shares = validateObject(value, context);
  for (const [signer, power] of Object.entries(shares)) {
    if (signer.trim().length === 0 || signer !== signer.trim()) {
      throw new FinancialDataCorruptionError(`${context} signer key must be a trimmed non-empty string`);
    }
    if (typeof power !== 'bigint') {
      throw new FinancialDataCorruptionError(`${context}.${signer} must be bigint`);
    }
  }
  return shares as Record<string, bigint>;
};

const validateValidators = (
  value: unknown,
  context: string,
): { validators: string[]; normalized: Set<string> } => {
  const values = validateArray<unknown>(value, context);
  if (values.length === 0) {
    throw new FinancialDataCorruptionError(`${context} cannot be empty`);
  }
  const normalized = new Set<string>();
  const validators: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const validator = values[index];
    if (typeof validator !== 'string' || validator.trim().length === 0 || validator !== validator.trim()) {
      throw new FinancialDataCorruptionError(
        `${context}[${index}] must be a trimmed non-empty string`,
      );
    }
    const signer = validator.trim().toLowerCase();
    if (normalized.has(signer)) {
      throw new FinancialDataCorruptionError(`${context} has duplicate signer`, {
        validator,
      });
    }
    normalized.add(signer);
    validators.push(validator);
  }
  return { validators, normalized };
};

const validateVotingPower = (
  validators: readonly string[],
  normalizedValidators: ReadonlySet<string>,
  shares: Readonly<Record<string, bigint>>,
  threshold: bigint,
  context: string,
): void => {
  const normalizedShares = new Map<string, bigint>();
  for (const [rawSigner, power] of Object.entries(shares)) {
    const signer = rawSigner.trim().toLowerCase();
    if (normalizedShares.has(signer)) {
      throw new FinancialDataCorruptionError(
        `${context}.shares has case-duplicate signer`,
        { rawSigner },
      );
    }
    normalizedShares.set(signer, power);
  }
  let totalPower = 0n;
  for (const validator of validators) {
    const power = normalizedShares.get(validator.trim().toLowerCase());
    if (typeof power !== 'bigint' || power <= 0n) {
      throw new FinancialDataCorruptionError(
        `${context}.shares missing positive power for validator`,
        { validator },
      );
    }
    if (power > 0xffffn) {
      throw new FinancialDataCorruptionError(
        `${context}.shares exceeds uint16 board encoding`,
        { validator, power },
      );
    }
    totalPower += power;
  }
  for (const signer of Object.keys(shares)) {
    if (!normalizedValidators.has(signer.trim().toLowerCase())) {
      throw new FinancialDataCorruptionError(
        `${context}.shares contains signer outside validators`,
        { shareSigner: signer },
      );
    }
  }
  if (totalPower < threshold) {
    throw new FinancialDataCorruptionError(
      `${context}.threshold exceeds total validator power`,
      { threshold, totalPower },
    );
  }
};

function assertConsensusConfig(
  config: Record<string, unknown>,
  context: string,
): asserts config is Record<string, unknown> & ConsensusConfig {
  if (config['mode'] !== 'proposer-based' && config['mode'] !== 'gossip-based') {
    throw new FinancialDataCorruptionError(
      `${context}.mode must be proposer-based or gossip-based`,
    );
  }
  const threshold = config['threshold'];
  if (typeof threshold !== 'bigint' || threshold <= 0n) {
    throw new FinancialDataCorruptionError(
      `${context}.threshold must be positive bigint`,
    );
  }
  if (threshold > 0xffffn) {
    throw new FinancialDataCorruptionError(
      `${context}.threshold exceeds uint16 board encoding`,
      { threshold },
    );
  }
  const { validators, normalized } = validateValidators(
    config['validators'],
    `${context}.validators`,
  );
  const shares = validateShares(config['shares'], `${context}.shares`);
  validateVotingPower(validators, normalized, shares, threshold, context);
}

export const validateConsensusConfig = (
  value: unknown,
  context = 'ConsensusConfig',
): ConsensusConfig => {
  const config = validateObject(value, context);
  assertConsensusConfig(config, context);
  return config;
};

/**
 * Quorum rule shared with the Rust `EntityFrameAuthority::is_single_signer`:
 * exactly one validator, and that validator's share alone reaches the
 * threshold. `{A:5,t:1}` and `{A:5,t:5}` are single-signer; `{A:1,t:5}` never
 * reaches quorum and `{A,B}` needs a second signature, so neither is.
 */
export const isSingleSignerBoard = (config: ConsensusConfig): boolean => {
  if (
    !config ||
    typeof config !== 'object' ||
    !Array.isArray(config.validators) ||
    config.validators.length !== 1 ||
    !(0 in config.validators) ||
    !config.shares ||
    typeof config.shares !== 'object'
  ) {
    return false;
  }
  const signer = config.validators[0];
  if (typeof signer !== 'string' || signer.trim().length === 0) return false;
  if (!Object.prototype.hasOwnProperty.call(config.shares, signer)) return false;
  const share = config.shares[signer];
  const threshold = config.threshold;
  if (typeof share !== 'bigint' || share <= 0n) return false;
  if (typeof threshold !== 'bigint' || threshold <= 0n) return false;
  return share >= threshold;
};

export const calculateQuorumPower = (config: ConsensusConfig, signers: string[]): bigint => {
  if (!Array.isArray(signers)) {
    throw new Error('ENTITY_QUORUM_INVALID_SIGNERS_ARRAY');
  }
  if (!config || typeof config !== 'object' || !Array.isArray(config.validators) || !config.shares || typeof config.shares !== 'object') {
    throw new Error('ENTITY_QUORUM_INVALID_CONFIG');
  }
  const validatorSet = new Set<string>();
  for (let i = 0; i < config.validators.length; i += 1) {
    if (!(i in config.validators)) {
      throw new Error(`ENTITY_QUORUM_SPARSE_VALIDATORS:${i}`);
    }
    const validator = config.validators[i];
    if (typeof validator !== 'string' || validator.trim().length === 0) {
      throw new Error(`ENTITY_QUORUM_INVALID_VALIDATOR:${i}`);
    }
    validatorSet.add(validator.trim().toLowerCase());
  }
  const uniqueSigners = new Set<string>();
  let total = 0n;
  for (let i = 0; i < signers.length; i += 1) {
    if (!(i in signers)) {
      throw new Error(`ENTITY_QUORUM_SPARSE_SIGNER:${i}`);
    }
    const rawSignerId = signers[i];
    if (typeof rawSignerId !== 'string' || rawSignerId.trim().length === 0) {
      throw new Error(`ENTITY_QUORUM_INVALID_SIGNER:${i}`);
    }
    const signerId = rawSignerId.trim().toLowerCase();
    if (uniqueSigners.has(signerId)) {
      throw new Error(`ENTITY_QUORUM_DUPLICATE_SIGNER:${rawSignerId}`);
    }
    uniqueSigners.add(signerId);
    if (!validatorSet.has(signerId)) {
      throw new Error(`ENTITY_QUORUM_UNKNOWN_SIGNER:${rawSignerId}`);
    }
    const shares = Object.entries(config.shares).find(
      ([shareSignerId]) => shareSignerId.trim().toLowerCase() === signerId,
    )?.[1];
    if (typeof shares !== 'bigint' || shares <= 0n) {
      throw new Error(`ENTITY_QUORUM_INVALID_SHARES:${rawSignerId}`);
    }
    total += shares;
  }
  return total;
};
