import type { RoutedEntityInput } from '../../types';
import type { EntityOutput } from '../../../entity/types';
import {
  toEntityId,
  toRuntimeId,
  toSignerId,
  type EntityId,
  type RuntimeId,
  type SignerId,
} from '../../../protocol/identity';
import { validateObject } from '../../../protocol/boundary/validation-primitives';
import { validateEntityInputPayload } from '../../../entity/consensus/replica-validation';
import { entityInputMergeKey } from '../../../entity/consensus/input/merge';
import { getEntityInputPhaseCombinationError } from '../../../entity/consensus/input/phase-views';
import { validateEntityTx } from '../../../entity/tx-validation';
import { canonicalizeBinaryPayload } from '../../../protocol/serialization/binary-codec';
import {
  requireBoundaryInteger,
  requireExactBoundaryKeys,
} from '../../../protocol/boundary-validation';
import type { FrameHash } from '../../../protocol/hashes';
import {
  toRuntimeHeight,
  toUnixMs,
  type EntityHeight,
  type RuntimeHeight,
  type UnixMs,
} from '../../../protocol/units';

const assertEntityMessagePayload: (
  input: Record<string, unknown>,
) => asserts input is Record<string, unknown> & EntityOutput = input => {
  if (
    input['entityTxs'] === undefined &&
    input['proposedFrame'] === undefined &&
    input['bftMessage'] === undefined &&
    input['hashPrecommits'] === undefined &&
    input['jPrefixAttestations'] === undefined &&
    input['leaderTimeoutVote'] === undefined
  ) {
    throw new Error(
      'FINANCIAL-SAFETY: entityTxs, proposedFrame, bftMessage, hashPrecommits, jPrefixAttestations, or leaderTimeoutVote required',
    );
  }
  validateEntityInputPayload(input, 'EntityInput');
};

export type ValidatedRoutedEntityInput = RoutedEntityInput & Readonly<{
  entityId: EntityId;
  signerId: SignerId;
  runtimeId?: RuntimeId;
  from?: RuntimeId;
  sourceRuntimeFrame?: Readonly<{
    height: RuntimeHeight;
    timestamp: UnixMs;
  }>;
  hashPrecommitFrame?: Readonly<{
    height: EntityHeight;
    frameHash: FrameHash;
  }>;
}>;

export type ValidatedDeliverableEntityInput = ValidatedRoutedEntityInput & Readonly<{
  runtimeId: RuntimeId;
}>;

function assertRoutedEntityInput(
  input: Record<string, unknown>,
): asserts input is Record<string, unknown> & ValidatedRoutedEntityInput {
  if (typeof input['entityId'] !== 'string' || input['entityId'].length === 0) {
    throw new Error(
      'FINANCIAL-SAFETY: entityId is missing or invalid - financial routing corruption detected',
    );
  }
  if (
    typeof input['signerId'] !== 'string' ||
    input['signerId'].trim().length === 0
  ) {
    throw new Error(
      'FINANCIAL-SAFETY: signerId is missing - entity input must target an exact signer replica',
    );
  }
  toEntityId(input['entityId']);
  toSignerId(input['signerId']);
  for (const field of ['runtimeId', 'from'] as const) {
    const runtimeId = input[field];
    if (runtimeId !== undefined) {
      if (typeof runtimeId !== 'string') {
        throw new Error(`FINANCIAL-SAFETY: ${field} must be a RuntimeId`);
      }
      toRuntimeId(runtimeId);
    }
  }
  if (input['sourceRuntimeFrame'] !== undefined) {
    const sourceFrame = validateObject(
      input['sourceRuntimeFrame'],
      'EntityInput.sourceRuntimeFrame',
    );
    requireExactBoundaryKeys(
      sourceFrame,
      ['height', 'timestamp'],
      [],
      'ENTITY_INPUT_SOURCE_RUNTIME_FRAME_FIELDS_INVALID',
    );
    toRuntimeHeight(requireBoundaryInteger(
      sourceFrame['height'],
      'ENTITY_INPUT_SOURCE_RUNTIME_HEIGHT_INVALID',
    ));
    toUnixMs(requireBoundaryInteger(
      sourceFrame['timestamp'],
      'ENTITY_INPUT_SOURCE_RUNTIME_TIMESTAMP_INVALID',
    ));
  }
  assertEntityMessagePayload(input);
}

export const decodeRoutedEntityInput = (value: unknown): ValidatedRoutedEntityInput => {
  const input = validateObject(value, 'EntityInput');
  assertRoutedEntityInput(input);
  const phaseError = getEntityInputPhaseCombinationError(input);
  if (phaseError) throw new Error(`FINANCIAL-SAFETY:${phaseError}`);
  return input;
};

/** Decode a committed Entity output before Runtime adds transport routing. */
export const decodeEntityOutput = (
  output: unknown,
): EntityOutput => {
  const value = validateObject(output, 'RoutedEntityOutput');
  if (typeof value['entityId'] !== 'string' || value['entityId'].length === 0) {
    throw new Error(
      'FINANCIAL-SAFETY: EntityOutput entityId is missing - routing corruption',
    );
  }
  if (value['runtimeId'] !== undefined || value['from'] !== undefined) {
    throw new Error(
      'FINANCIAL-SAFETY: EntityOutput cannot contain Runtime transport routing',
    );
  }
  if (value['signerId'] !== undefined) {
    assertRoutedEntityInput(value);
    return value;
  }
  assertEntityMessagePayload(value);
  return value;
};

/**
 * Wire bytes decode to values no local code builds: `-0`, a DataView, an
 * `undefined` inside signed evidence. Field checks accept them, but the input
 * merge encodes and hashes the same bytes after the Runtime frame started to
 * mutate, where a throw is a halt. Run the exact EntityTx decoder, the codec
 * walk and the merge identity here, while a throw refuses only this message.
 */
export const assertWireEntityInput = (input: RoutedEntityInput, code: string): void => {
  input.entityTxs?.forEach((tx, index) => validateEntityTx(tx, `${code}_TX_${index}`));
  canonicalizeBinaryPayload(input);
  entityInputMergeKey(input);
};

/** Network delivery additionally requires an already resolved Runtime. */
function assertDeliverableRuntime(
  input: Record<string, unknown> & ValidatedRoutedEntityInput,
): asserts input is Record<string, unknown> & ValidatedDeliverableEntityInput {
  if (input.runtimeId === undefined) {
    throw new Error(
      'FINANCIAL-SAFETY: Deliverable EntityOutput missing runtimeId',
    );
  }
}

export const validateDeliverableEntityInput = (
  output: unknown,
): ValidatedDeliverableEntityInput => {
  const value = validateObject(output, 'DeliverableEntityInput');
  assertRoutedEntityInput(value);
  assertDeliverableRuntime(value);
  return value;
};
