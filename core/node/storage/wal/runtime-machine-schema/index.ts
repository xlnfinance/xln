import type { RuntimeReplica } from '../../../../runtime/types';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { toRuntimeId } from '../../../../protocol/identity';
import { validateBrowserVmState } from '../../../../runtime/decode/browser';
import { validateJReplicas } from '../../../../runtime/decode/j-schema';
import { validateDurableRuntimeState } from './runtime-state';
import {
  requireBoolean,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireFiniteNumber,
  requireString,
} from '../../../../protocol/boundary-validation';

const validateStorageConfig = (value: unknown, code: string): void => {
  const storage = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(storage, [], [
    'enabled', 'snapshotPeriodFrames', 'retainSnapshots', 'epochMaxBytes',
    'retainArchivedEpochs',
    'materializePeriodFrames', 'canonicalHashPeriodFrames', 'accountMerkleRadix',
  ], `${code}_FIELDS`);
  if (storage['enabled'] !== undefined) requireBoolean(storage['enabled'], `${code}_ENABLED`);
  for (const field of [
    'snapshotPeriodFrames', 'retainSnapshots', 'epochMaxBytes',
    'materializePeriodFrames', 'canonicalHashPeriodFrames',
  ]) if (storage[field] !== undefined) requireBoundaryInteger(storage[field], `${code}_${field.toUpperCase()}`);
  if (storage['retainArchivedEpochs'] !== undefined) {
    requireBoundaryInteger(storage['retainArchivedEpochs'], `${code}_RETAINARCHIVEDEPOCHS`, 0);
  }
  if (storage['accountMerkleRadix'] !== undefined && storage['accountMerkleRadix'] !== 16 && storage['accountMerkleRadix'] !== 256) {
    throw new Error(`${code}_ACCOUNT_MERKLE_RADIX`);
  }
};

export const decodeRuntimeConfig = (
  value: unknown,
  code: string,
): RuntimeReplica['runtimeConfig'] => {
  const config = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(config, ['minFrameDelayMs'], [
    'loopIntervalMs',
    'entityConsensusStateWarningBytes', 'advertiseProfileMirrors', 'performance', 'storage',
  ], `${code}_FIELDS`);
  requireBoundaryInteger(config['minFrameDelayMs'], `${code}_MINFRAMEDELAYMS`, 0);
  for (const field of [
    'loopIntervalMs', 'entityConsensusStateWarningBytes',
  ]) if (config[field] !== undefined) requireFiniteNumber(config[field], `${code}_${field.toUpperCase()}`, 0);
  if (config['advertiseProfileMirrors'] !== undefined) {
    requireBoolean(config['advertiseProfileMirrors'], `${code}_ADVERTISE_PROFILE_MIRRORS`);
  }
  if (config['performance'] !== undefined) {
    const performance = requireBoundaryRecord(config['performance'], `${code}_PERFORMANCE`);
    requireExactBoundaryKeys(performance, [], [
      'maxCloneBytes', 'maxCloneMs', 'maxReducerMs', 'maxWalMs',
    ], `${code}_PERFORMANCE_FIELDS`);
    for (const field of ['maxCloneBytes', 'maxCloneMs', 'maxReducerMs', 'maxWalMs']) {
      if (performance[field] !== undefined) {
        requireFiniteNumber(performance[field], `${code}_PERFORMANCE_${field.toUpperCase()}`, 0);
      }
    }
  }
  if (config['storage'] !== undefined) validateStorageConfig(config['storage'], `${code}_STORAGE`);
  return structuredClone(config) as RuntimeReplica['runtimeConfig'];
};

/** Checked by `validateDurableRuntimeMachineSnapshot` whenever the bytes come from a file or a peer. */
export type DurableRuntimeMachineSnapshot = Record<string, unknown> & Readonly<{
  jReplicas: Array<[string, JReplica]>;
  infrastructure?: NonNullable<RuntimeReplica['infrastructure']>;
}>;

export const validateDurableRuntimeMachineSnapshot = (
  value: unknown,
  code: string,
): DurableRuntimeMachineSnapshot => {
  const snapshot = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(snapshot, ['runtimeConfig', 'jReplicas'], [
    'runtimeId', 'activeJurisdiction', 'browserVMState', 'infrastructure',
  ], `${code}_FIELDS`);
  if (snapshot['runtimeId'] !== undefined) {
    toRuntimeId(requireString(snapshot['runtimeId'], `${code}_RUNTIME_ID`));
  }
  if (snapshot['activeJurisdiction'] !== undefined) requireString(snapshot['activeJurisdiction'], `${code}_ACTIVE_JURISDICTION`);
  if (snapshot['browserVMState'] !== undefined) validateBrowserVmState(snapshot['browserVMState'], `${code}_BROWSER_VM_STATE`);
  decodeRuntimeConfig(snapshot['runtimeConfig'], `${code}_RUNTIME_CONFIG`);
  if (snapshot['infrastructure'] !== undefined) validateDurableRuntimeState(snapshot['infrastructure'], `${code}_RUNTIME_STATE`);
  validateJReplicas(snapshot['jReplicas'], `${code}_J_REPLICAS`);
  return snapshot as DurableRuntimeMachineSnapshot;
};
