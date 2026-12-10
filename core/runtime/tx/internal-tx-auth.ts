import { assertJAuthorityRuntimeTxAuthorized } from '../../jurisdiction/machine/registration-evidence';
import { assertRuntimeAdapterCommandTxAuthorized } from '../command/frontier-auth';
import { assertEntityRegistryActionRuntimeTxAuthorized } from '../registration/entity-registry-action-submit-auth';
import { assertJSubmitRuntimeTxAuthorized } from '../j-submit/j-submit-state';
import { assertJImportResultRuntimeTxAuthorized } from '../j-submit/jurisdiction-import';
import { assertNumberedRegistrationTxAuthorized } from '../registration/numbered/numbered-registration-auth';
import { assertGovernanceResultRuntimeTxAuthorized } from '../registration/governance-submit-state';
import { assertCheckpointBarrierRuntimeTxAuthorized } from '../checkpoint/barrier';
import type { RuntimeInput, RuntimeTx } from '../types';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Internal Runtime transactions carry process-local capabilities at admission.
 * A durable pending input may recover those capabilities only because this
 * boundary proved them before WAL serialization. Trusting a decoded tx.type
 * without this pre-persistence proof would turn hostile public input into a
 * privileged local command after restart.
 */
export const assertRuntimeTxCapabilitiesAuthorized = (
  tx: RuntimeTx,
  replay = false,
): void => {
  if (typeof replay !== 'boolean') {
    throw new Error('RUNTIME_TX_CAPABILITY_REPLAY_FLAG_INVALID');
  }
  if (!isRecord(tx) || typeof tx.type !== 'string' || tx.type.trim().length === 0) {
    throw new Error('RUNTIME_TX_CAPABILITY_TX_INVALID');
  }
  assertCheckpointBarrierRuntimeTxAuthorized(tx, replay);
  assertJSubmitRuntimeTxAuthorized(tx, replay);
  assertJAuthorityRuntimeTxAuthorized(tx, replay);
  assertJImportResultRuntimeTxAuthorized(tx, replay);
  assertEntityRegistryActionRuntimeTxAuthorized(tx, replay);
  assertRuntimeAdapterCommandTxAuthorized(tx, replay);
  assertNumberedRegistrationTxAuthorized(tx, replay);
  assertGovernanceResultRuntimeTxAuthorized(tx, replay);
};

export const assertRuntimeInputCapabilitiesAuthorized = (
  input: RuntimeInput,
  replay = false,
): void => {
  if (typeof replay !== 'boolean') {
    throw new Error('RUNTIME_TX_CAPABILITY_REPLAY_FLAG_INVALID');
  }
  if (!isRecord(input) || !Array.isArray(input.runtimeTxs)) {
    throw new Error('RUNTIME_INPUT_CAPABILITY_TXS_INVALID');
  }
  for (let i = 0; i < input.runtimeTxs.length; i += 1) {
    if (!(i in input.runtimeTxs)) {
      throw new Error('RUNTIME_TX_CAPABILITY_TX_INVALID');
    }
    assertRuntimeTxCapabilitiesAuthorized(input.runtimeTxs[i]!, replay);
  }
};
