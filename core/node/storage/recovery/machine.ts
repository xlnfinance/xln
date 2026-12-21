import { ethers, getBytes } from 'ethers';
import {
  assertLocalEntityCryptoKeys,
  provisionEntityEncryptionKey,
} from '../../../entity/auth/crypto';
import { safeStringify } from '../../../protocol/serialization';
import { deriveEntityEncryptionPrivateKey } from '../../../runtime/registration/entity-creation/crypto';
import type { RuntimeReplica } from '../../../runtime/types';
import { canonicalizeStorageAuditValue } from '../canonical-hash';
import {
  buildStorageRuntimeMachineSnapshot,
  projectReplayVerifiableRuntimeMachine,
} from '../wal/snapshot';

export const restoreEntityKeysFromAuthoritativeSnapshot = (
  env: RuntimeReplica,
): void => {
  const retainedSeeds = env.infrastructure?.entityEncryptionSeeds;
  if (!retainedSeeds) return;
  for (const [entityId, seed] of retainedSeeds) {
    provisionEntityEncryptionKey(
      env,
      entityId,
      deriveEntityEncryptionPrivateKey(getBytes(seed), entityId),
    );
  }
};

export const restoreAndAssertLocalEntityCryptoKeys = (
  env: RuntimeReplica,
): void => {
  restoreEntityKeysFromAuthoritativeSnapshot(env);
  assertLocalEntityCryptoKeys(env);
};

const canonicalMachine = (machine: Record<string, unknown>): string =>
  safeStringify(canonicalizeStorageAuditValue(machine));

const nestedFields = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

export const listRecoveryRuntimeMachineMismatchFields = (
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
): string[] => {
  const fields = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
  return fields.flatMap(field => {
    if (Object.hasOwn(expected, field) !== Object.hasOwn(actual, field)) return [field];
    const [left, right] = [expected[field], actual[field]];
    if (canonicalMachine({ value: left }) === canonicalMachine({ value: right })) return [];
    // Infrastructure has no field of this name, so the descent is one level deep.
    if (field !== 'infrastructure') return [field];
    return listRecoveryRuntimeMachineMismatchFields(nestedFields(left), nestedFields(right))
      .map(nested => `infrastructure.${nested}`);
  });
};

const readMachineField = (
  machine: Record<string, unknown>,
  field: string,
): unknown => {
  if (!field.startsWith('infrastructure.')) return machine[field];
  const state = machine['infrastructure'];
  if (!state || typeof state !== 'object') return undefined;
  return (state as Record<string, unknown>)[
    field.slice('infrastructure.'.length)
  ];
};

export const assertRecoveryRuntimeMachineMatches = (
  env: RuntimeReplica,
  expectedMachine: Record<string, unknown>,
  height: number,
): void => {
  const actualMachine = projectReplayVerifiableRuntimeMachine(
    buildStorageRuntimeMachineSnapshot(env),
  );
  const expectedMachineForReplay =
    projectReplayVerifiableRuntimeMachine(expectedMachine);
  const actual = canonicalMachine(actualMachine);
  const expected = canonicalMachine(expectedMachineForReplay);
  if (actual === expected) return;

  const fields = listRecoveryRuntimeMachineMismatchFields(
    expectedMachineForReplay,
    actualMachine,
  );
  const firstField = fields[0] || 'unknown';
  const expectedValue = readMachineField(
    expectedMachineForReplay,
    firstField,
  );
  const actualValue = readMachineField(actualMachine, firstField);
  // Digests only: machine fields include infrastructure.entityEncryptionSeeds,
  // and this message reaches logs and incident journals.
  const fieldEvidence = (value: unknown) => {
    if (value === undefined) return { present: false };
    const encoded = canonicalMachine({ value });
    return { present: true, bytes: encoded.length, digest: ethers.keccak256(ethers.toUtf8Bytes(encoded)) };
  };
  const detail = canonicalMachine({
    actual: fieldEvidence(actualValue),
    expected: fieldEvidence(expectedValue),
  });
  throw new Error(
    `RECOVERY_JOURNAL_RUNTIME_MACHINE_MISMATCH:height=${height}:` +
    `fields=${fields.join(',') || 'unknown'}:` +
    `expected=${ethers.keccak256(ethers.toUtf8Bytes(expected))}:` +
    `actual=${ethers.keccak256(ethers.toUtf8Bytes(actual))}:` +
    `detail=${detail}`,
  );
};
