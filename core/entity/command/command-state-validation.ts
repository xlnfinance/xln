import { LIMITS } from '../../config/constants';
import {
  FinancialDataCorruptionError,
  validateMapInstance,
  validateObject,
} from '../../protocol/boundary/validation-primitives';
import type { ConsensusConfig } from '../types';
import { assertEntityRegistryActionIntent } from '../entity-registry-action';

const MAX_UINT256 = (1n << 256n) - 1n;

const validateCommandNonces = (value: unknown, context: string): void => {
  if (value === undefined) return;
  const state = validateObject(value, `${context}.entityCommandNonces`);
  if (
    state['version'] !== 1 ||
    typeof state['boardHash'] !== 'string' ||
    !/^0x[0-9a-f]{64}$/.test(state['boardHash']) ||
    !Number.isSafeInteger(state['boardEpoch']) ||
    Number(state['boardEpoch']) < 0
  ) {
    throw new FinancialDataCorruptionError(
      `${context}.entityCommandNonces header invalid`,
    );
  }
  const bySigner = validateMapInstance(
    state['bySigner'],
    `${context}.entityCommandNonces.bySigner`,
  );
  if (bySigner.size > LIMITS.MAX_VALIDATORS) {
    throw new FinancialDataCorruptionError(
      `${context}.entityCommandNonces exceeds bounded signer slots`,
    );
  }
  const seenSigners = new Set<string>();
  for (const [rawSignerId, rawRecord] of bySigner) {
    const isCanonicalSigner =
      typeof rawSignerId === 'string' &&
      rawSignerId.length > 0 &&
      rawSignerId === rawSignerId.trim().toLowerCase() &&
      !seenSigners.has(rawSignerId);
    const record =
      rawRecord && typeof rawRecord === 'object' && !Array.isArray(rawRecord)
        ? (rawRecord as { nonce?: unknown; commandHash?: unknown })
        : null;
    if (
      !isCanonicalSigner ||
      !record ||
      Object.keys(record).sort().join(',') !== 'commandHash,nonce' ||
      typeof record.nonce !== 'bigint' ||
      record.nonce < 1n ||
      record.nonce > MAX_UINT256 ||
      typeof record.commandHash !== 'string' ||
      !/^0x[0-9a-f]{64}$/.test(record.commandHash)
    ) {
      throw new FinancialDataCorruptionError(
        `${context}.entityCommandNonces contains invalid signer, nonce, or command hash`,
      );
    }
    seenSigners.add(rawSignerId);
  }
};

export const validateEntityCommandState = (
  entity: Record<string, unknown>,
  config: ConsensusConfig,
  context: string,
): void => {
  validateCommandNonces(entity['entityCommandNonces'], context);
  if (entity['entityRegistryActionState'] === undefined) return;
  const state = validateObject(
    entity['entityRegistryActionState'],
    `${context}.entityRegistryActionState`,
  );
  if (
    state['version'] !== 1 ||
    typeof state['confirmedNonce'] !== 'bigint' ||
    state['confirmedNonce'] < 0n ||
    state['confirmedNonce'] > MAX_UINT256 ||
    !Number.isSafeInteger(state['generation']) ||
    Number(state['generation']) < 0
  ) {
    throw new FinancialDataCorruptionError(
      `${context}.entityRegistryActionState header invalid`,
    );
  }
  if (state['pending'] === undefined) return;
  const pending = validateObject(
    state['pending'],
    `${context}.entityRegistryActionState.pending`,
  );
  validateObject(
    pending['payload'],
    `${context}.entityRegistryActionState.pending.payload`,
  );
  if (
    typeof pending['actionNonce'] !== 'bigint' ||
    pending['actionNonce'] > MAX_UINT256 ||
    pending['actionNonce'] !== state['confirmedNonce'] + 1n ||
    pending['generation'] !== state['generation']
  ) {
    throw new FinancialDataCorruptionError(
      `${context}.entityRegistryActionState.pending invalid`,
    );
  }
  const jurisdiction = config.jurisdiction;
  if (!jurisdiction?.chainId) {
    throw new FinancialDataCorruptionError(
      `${context}.entityRegistryActionState jurisdiction missing`,
    );
  }
  try {
    assertEntityRegistryActionIntent(pending, {
        chainId: jurisdiction.chainId,
        entityRegistryAddress: jurisdiction.entityRegistryAddress,
        depositoryAddress: jurisdiction.depositoryAddress,
        entityId: (() => {
          if (typeof entity['entityId'] !== 'string' || !entity['entityId']) {
            throw new FinancialDataCorruptionError(
              `${context}.entityRegistryActionState entityId invalid`,
            );
          }
          return entity['entityId'];
        })(),
    });
  } catch (error) {
    throw new FinancialDataCorruptionError(
      `${context}.entityRegistryActionState.pending cryptographic binding invalid`,
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
};
