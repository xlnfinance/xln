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
  const signer = config.validators.length === 1 ? config.validators[0] : undefined;
  if (typeof signer !== 'string') return false;
  const normalizedSigner = signer.trim().toLowerCase();
  if (!normalizedSigner) return false;
  const share =
    config.shares[signer] ??
    Object.entries(config.shares).find(
      ([shareSigner]) => shareSigner.trim().toLowerCase() === normalizedSigner,
    )?.[1];
  if (share === undefined) return false;
  try {
    const shareBigInt = BigInt(share);
    const thresholdBigInt = BigInt(config.threshold ?? 0);
    return thresholdBigInt > 0n && shareBigInt > 0n && shareBigInt >= thresholdBigInt;
  } catch {
    return false;
  }
};

export const calculateQuorumPower = (config: ConsensusConfig, signers: string[]): bigint => {
  const uniqueSigners = new Set<string>();
  return signers.reduce((total, rawSignerId) => {
    const signerId = rawSignerId.trim().toLowerCase();
    if (uniqueSigners.has(signerId)) {
      throw new Error(`ENTITY_QUORUM_DUPLICATE_SIGNER:${rawSignerId}`);
    }
    uniqueSigners.add(signerId);
    if (!config.validators.some(validator => validator.trim().toLowerCase() === signerId)) {
      throw new Error(`ENTITY_QUORUM_UNKNOWN_SIGNER:${rawSignerId}`);
    }
    const shares = Object.entries(config.shares).find(
      ([shareSignerId]) => shareSignerId.trim().toLowerCase() === signerId,
    )?.[1];
    if (typeof shares !== 'bigint' || shares <= 0n) {
      throw new Error(`ENTITY_QUORUM_INVALID_SHARES:${rawSignerId}`);
    }
    return total + shares;
  }, 0n);
};
