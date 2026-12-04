import type { RuntimeEntityInputsEnvelope } from '../../../../runtime/types';
import { LIMITS } from '../../../../config/constants';
import {
  validateDeliverableEntityInput,
  type ValidatedDeliverableEntityInput,
} from '../../../../runtime/delivery/topology/routing-validation';
import { validateEntityTx } from '../../../../entity/tx-validation';
import { decodeRuntimeId } from './runtime-id';
import type { RuntimeId } from '../../../../protocol/identity';
import {
  toRuntimeHeight,
  toUnixMs,
  type RuntimeHeight,
  type UnixMs,
} from '../../../../protocol/units';
import {
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../../protocol/boundary-validation';

export const MAX_P2P_ENTITY_INPUTS = LIMITS.MAX_P2P_ENTITY_INPUTS_PER_ENVELOPE;

export type DecodedRuntimeEntityInputsEnvelope = Omit<
  RuntimeEntityInputsEnvelope,
  'sourceRuntimeId' | 'sourceRuntimeHeight' | 'sourceRuntimeTimestamp' | 'entityInputs'
> & Readonly<{
  sourceRuntimeId: RuntimeId;
  sourceRuntimeHeight: RuntimeHeight;
  sourceRuntimeTimestamp: UnixMs;
  entityInputs: ValidatedDeliverableEntityInput[];
}>;

const requireFrameCoordinate = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`P2P_ENTITY_INPUTS_ENVELOPE_${field}_INVALID`);
  }
  return value;
};

const decodeAtomicPair = (
  value: unknown,
  inputCount: number,
): RuntimeEntityInputsEnvelope['atomicCrossJurisdictionPair'] => {
  if (value === undefined) return undefined;
  const pair = requireBoundaryRecord(
    value,
    'P2P_ENTITY_INPUTS_ENVELOPE_ATOMIC_PAIR_INVALID',
  );
  requireExactBoundaryKeys(
    pair,
    ['phase', 'pairKey'],
    [],
    'P2P_ENTITY_INPUTS_ENVELOPE_ATOMIC_PAIR_FIELDS_INVALID',
  );
  const phase = pair['phase'];
  const pairKey = pair['pairKey'];
  if (
    (phase !== 'proposal' && phase !== 'ack') ||
    typeof pairKey !== 'string' ||
    pairKey.length === 0 ||
    inputCount !== 2
  ) {
    throw new Error('P2P_ENTITY_INPUTS_ENVELOPE_ATOMIC_PAIR_INVALID');
  }
  return { phase, pairKey };
};

/**
 * Decode authenticated plaintext before it crosses from transport into the
 * Runtime machine. Encryption proves confidentiality, not schema validity.
 */
export const decodeRuntimeEntityInputsEnvelope = (value: unknown): DecodedRuntimeEntityInputsEnvelope => {
  const envelope = requireBoundaryRecord(value, 'P2P_ENTITY_INPUTS_ENVELOPE_INVALID');
  requireExactBoundaryKeys(
    envelope,
    ['sourceRuntimeId', 'sourceRuntimeHeight', 'sourceRuntimeTimestamp', 'entityInputs'],
    ['atomicCrossJurisdictionPair', 'sourceSignature'],
    'P2P_ENTITY_INPUTS_ENVELOPE_FIELDS_INVALID',
  );
  let sourceRuntimeId: RuntimeId;
  try {
    sourceRuntimeId = decodeRuntimeId(envelope['sourceRuntimeId']);
  } catch {
    throw new Error('P2P_ENTITY_INPUTS_ENVELOPE_SOURCE_RUNTIME_INVALID');
  }
  const sourceSignature = envelope['sourceSignature'];
  if (sourceSignature !== undefined && (typeof sourceSignature !== 'string' || !/^0x[0-9a-f]{130}$/.test(sourceSignature))) {
    throw new Error('P2P_ENTITY_INPUTS_ENVELOPE_SOURCE_SIGNATURE_INVALID');
  }
  if (!Array.isArray(envelope['entityInputs'])) {
    throw new Error('P2P_ENTITY_INPUTS_ENVELOPE_INPUTS_INVALID');
  }
  if (envelope['entityInputs'].length > MAX_P2P_ENTITY_INPUTS) {
    throw new Error(
      `P2P_ENTITY_INPUTS_ENVELOPE_INPUTS_TOO_MANY:${envelope['entityInputs'].length}:${MAX_P2P_ENTITY_INPUTS}`,
    );
  }
  if (envelope['entityInputs'].length === 0) {
    throw new Error('P2P_ENTITY_INPUTS_ENVELOPE_EMPTY');
  }
  const atomicCrossJurisdictionPair = decodeAtomicPair(
    envelope['atomicCrossJurisdictionPair'],
    envelope['entityInputs'].length,
  );
  const entityInputs = envelope['entityInputs'].map((raw, index) => {
    const input = validateDeliverableEntityInput(raw);
    // Routing validation checks only each EntityTx type name. Run the exact
    // decoder here, at the one inbound transport boundary: a peer accountInput
    // is otherwise first parsed inside the Account transition, where a missing
    // ACK height or a numeric amount throws past the typed-reject boundary and
    // halts the Runtime. Rejected here, the same bytes fail only this message.
    input.entityTxs?.forEach((tx, txIndex) => {
      validateEntityTx(tx, `P2P_ENTITY_INPUTS_ENVELOPE_INPUT_${index}_TX_${txIndex}`);
    });
    return input;
  });
  return {
    sourceRuntimeId,
    ...(sourceSignature !== undefined ? { sourceSignature } : {}),
    sourceRuntimeHeight: toRuntimeHeight(requireFrameCoordinate(envelope['sourceRuntimeHeight'], 'HEIGHT')),
    sourceRuntimeTimestamp: toUnixMs(requireFrameCoordinate(envelope['sourceRuntimeTimestamp'], 'TIMESTAMP')),
    entityInputs,
    ...(atomicCrossJurisdictionPair ? { atomicCrossJurisdictionPair } : {}),
  };
};
