import type { RuntimeEntityInputsEnvelope } from '../../../../runtime/types';
import { LIMITS } from '../../../../config/constants';
import {
  assertWireEntityInput,
  validateDeliverableEntityInput,
  type ValidatedDeliverableEntityInput,
} from '../../../../runtime/delivery/topology/routing-validation';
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
import { encodeBinaryPayload } from '../../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../../protocol/crypto/keccak-text';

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

export type EntityInputsEnvelopeSummary = Readonly<{
  sourceRuntimeHeight: number;
  inputs: number;
  entityIds: string[];
  signerIds: string[];
  txTypes: string[];
  bytes: number;
  hash: string;
}>;

/**
 * What logs and diagnostics keep of a refused envelope. Its size never depends on what the peer sent:
 * the sender still holds the envelope in its outbox, and the height and the hash find it there. It must encode
 * every value that the decoder accepts, an explicit `undefined` too: a throw here would replace the refusal.
 */
export const summarizeEntityInputsEnvelope = (envelope: RuntimeEntityInputsEnvelope): EntityInputsEnvelopeSummary => {
  const encoded = encodeBinaryPayload(envelope);
  const firstDistinct = (values: string[]): string[] => [...new Set(values)].slice(0, 8);
  return {
    sourceRuntimeHeight: envelope.sourceRuntimeHeight,
    inputs: envelope.entityInputs.length,
    entityIds: firstDistinct(envelope.entityInputs.map(input => input.entityId)),
    signerIds: firstDistinct(envelope.entityInputs.map(input => input.signerId)),
    txTypes: firstDistinct(envelope.entityInputs.flatMap(input => (input.entityTxs ?? []).map(tx => tx.type))),
    bytes: encoded.byteLength,
    hash: keccakBytesHash(encoded),
  };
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
    // Provenance and cohort markers belong to the envelope: receivers stamp
    // them. A marker smuggled on one input would pair two unrelated Entities.
    requireExactBoundaryKeys(
      { ...input },
      ['entityId', 'signerId', 'runtimeId'],
      ['entityTxs', 'proposedFrame', 'hashPrecommitFrame', 'hashPrecommits', 'jPrefixAttestations', 'leaderTimeoutVote', 'bftMessage'],
      `P2P_ENTITY_INPUTS_ENVELOPE_INPUT_${index}_FIELDS`,
    );
    assertWireEntityInput(input, `P2P_ENTITY_INPUTS_ENVELOPE_INPUT_${index}`);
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
