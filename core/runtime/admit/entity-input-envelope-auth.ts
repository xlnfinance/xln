import { keccakBytesHash } from '../../protocol/crypto/keccak-text';

import { getSignerAddress, signAccountFrame, verifyAccountSignature } from '../../account/crypto.ts';
import { normalizeRuntimeId } from '../../protocol/identity/runtime-id.ts';
import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import type {
  RuntimeEntityInputsEnvelope,
  RuntimeReplica,
  UnsignedRuntimeEntityInputsEnvelope,
} from '../types.ts';

const ENVELOPE_SIGNATURE_DOMAIN = 'xln.runtime.entity-inputs-envelope.v1';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const unsignedEnvelope = (
  envelope: RuntimeEntityInputsEnvelope,
): UnsignedRuntimeEntityInputsEnvelope => {
  const { sourceSignature: _sourceSignature, ...body } = envelope;
  return body;
};

const hashRuntimeEntityInputsEnvelope = (
  targetRuntimeIdRaw: string,
  body: UnsignedRuntimeEntityInputsEnvelope,
): string => {
  const targetRuntimeId = normalizeRuntimeId(targetRuntimeIdRaw);
  if (!targetRuntimeId) throw new Error('RUNTIME_ENTITY_INPUTS_TARGET_RUNTIME_INVALID');
  return keccakBytesHash(encodeCanonicalConsensusBytes([
    ENVELOPE_SIGNATURE_DOMAIN,
    targetRuntimeId,
    body,
  ]));
};

const assertOwnedSource = (env: RuntimeReplica, body: UnsignedRuntimeEntityInputsEnvelope): string => {
  if (!isRecord(env) || !isRecord(body)) {
    throw new Error('RUNTIME_ENTITY_INPUTS_SOURCE_OWNER_MISMATCH');
  }
  const sourceRuntimeId = normalizeRuntimeId(body.sourceRuntimeId);
  const ownerRuntimeId = normalizeRuntimeId(getSignerAddress(env, '1'));
  if (!sourceRuntimeId || sourceRuntimeId !== ownerRuntimeId || sourceRuntimeId !== normalizeRuntimeId(env.runtimeId)) {
    throw new Error('RUNTIME_ENTITY_INPUTS_SOURCE_OWNER_MISMATCH');
  }
  return sourceRuntimeId;
};

/** Canonical unsigned envelope; the sealed-box (relay) send path signs it. */
export const buildUnsignedRuntimeEntityInputsEnvelope = (
  env: RuntimeReplica,
  body: UnsignedRuntimeEntityInputsEnvelope,
): RuntimeEntityInputsEnvelope => ({ ...body, sourceRuntimeId: assertOwnedSource(env, body) });

export const signRuntimeEntityInputsEnvelope = (
  env: RuntimeReplica,
  targetRuntimeId: string,
  body: UnsignedRuntimeEntityInputsEnvelope,
): RuntimeEntityInputsEnvelope => {
  const canonicalBody = unsignedEnvelope({ ...body, sourceRuntimeId: assertOwnedSource(env, body) });
  return {
    ...canonicalBody,
    sourceSignature: signAccountFrame(
      env,
      '1',
      hashRuntimeEntityInputsEnvelope(targetRuntimeId, canonicalBody),
    ).toLowerCase(),
  };
};

/**
 * `sessionAuthenticated`: the transport already bound every frame to `from`
 * through handshake-derived session keys (keyed direct session). Only then is
 * an unsigned envelope acceptable; sealed-box relay delivery must carry the
 * source signature.
 */
export const assertRuntimeEntityInputsEnvelopeSource = (
  env: RuntimeReplica,
  transportSourceRaw: string,
  envelope: RuntimeEntityInputsEnvelope,
  sessionAuthenticated = false,
): { sourceRuntimeId: string; localRuntimeId: string } => {
  if (typeof sessionAuthenticated !== 'boolean') {
    throw new Error('INBOUND_ENTITY_INPUTS_SESSION_AUTH_INVALID');
  }
  if (!isRecord(envelope)) {
    throw new Error('INBOUND_ENTITY_INPUTS_SOURCE_RUNTIME_MISMATCH');
  }
  if (!isRecord(env)) {
    throw new Error('INBOUND_ENTITY_INPUTS_TARGET_RUNTIME_INVALID');
  }
  const sourceRuntimeId = normalizeRuntimeId(envelope.sourceRuntimeId);
  const transportSource = normalizeRuntimeId(transportSourceRaw);
  const localRuntimeId = normalizeRuntimeId(env.runtimeId);
  if (!sourceRuntimeId || sourceRuntimeId !== transportSource) {
    throw new Error('INBOUND_ENTITY_INPUTS_SOURCE_RUNTIME_MISMATCH');
  }
  if (!localRuntimeId) throw new Error('INBOUND_ENTITY_INPUTS_TARGET_RUNTIME_INVALID');
  if (sessionAuthenticated) return { sourceRuntimeId, localRuntimeId };
  if (typeof envelope.sourceSignature !== 'string' || envelope.sourceSignature.trim().length === 0) {
    throw new Error('INBOUND_ENTITY_INPUTS_SOURCE_SIGNATURE_MISSING');
  }
  if (!verifyAccountSignature(
    { quietRuntimeLogs: true },
    sourceRuntimeId,
    hashRuntimeEntityInputsEnvelope(localRuntimeId, unsignedEnvelope(envelope)),
    envelope.sourceSignature,
  )) {
    throw new Error('INBOUND_ENTITY_INPUTS_SOURCE_SIGNATURE_INVALID');
  }
  return { sourceRuntimeId, localRuntimeId };
};
