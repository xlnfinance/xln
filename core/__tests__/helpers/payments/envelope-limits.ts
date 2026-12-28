import { LIMITS } from '../../../config/constants';
import type { DecodedOnionLayer } from '../../../protocol/htlc/codec/onion';
import { safeStringify } from '../../../protocol/serialization';

const MAX_ENVELOPE_SERIALIZED_BYTES = LIMITS.MAX_FRAME_SIZE_BYTES;

/**
 * Validate envelope structure
 *
 * @param envelope - Envelope to validate
 * @returns true if valid, throws if invalid
 */
export function validateEnvelope(envelope: DecodedOnionLayer): boolean {
  const serialized = safeStringify(envelope);
  if (new TextEncoder().encode(serialized).byteLength > MAX_ENVELOPE_SERIALIZED_BYTES) {
    throw new Error(`Envelope exceeds ${MAX_ENVELOPE_SERIALIZED_BYTES} bytes`);
  }
  if ('finalRecipient' in envelope) {
    if (!/^0x[0-9a-f]{64}$/.test(envelope.secret)) throw new Error('Final recipient envelope must have secret');
    if (envelope.description !== undefined && typeof envelope.description !== 'string') {
      throw new Error('Final recipient envelope description must be string');
    }
    // UTF-8 bytes, the unit the prepared Entity context and Rust (String::len)
    // enforce. Counting UTF-16 units admitted 256 "€" (768 bytes) here and
    // then halted the recipient when its own prepared context failed validation.
    if (
      envelope.description !== undefined
      && new TextEncoder().encode(envelope.description).byteLength > LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH
    ) {
      throw new Error(`Envelope description exceeds ${LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH} UTF-8 bytes`);
    }
    if (envelope.startedAtMs !== undefined) {
      if (!Number.isFinite(envelope.startedAtMs) || envelope.startedAtMs <= 0) {
        throw new Error('Final recipient envelope startedAtMs must be positive number');
      }
    }
  } else {
    if (!envelope.nextHop) {
      throw new Error('Intermediary envelope must have nextHop');
    }
    if (!envelope.innerEnvelope) {
      throw new Error('Intermediary envelope must have innerEnvelope');
    }
    if (typeof envelope.forwardAmount !== 'string' || envelope.forwardAmount.length === 0) {
      throw new Error('Intermediary envelope must have forwardAmount');
    }
    try {
      const forwardAmount = BigInt(envelope.forwardAmount);
      if (forwardAmount <= 0n) {
        throw new Error('Intermediary envelope forwardAmount must be > 0');
      }
    } catch {
      throw new Error('Intermediary envelope forwardAmount must be a valid bigint string');
    }
    if ('secret' in envelope) {
      throw new Error('Intermediary envelope must not have secret (privacy leak!)');
    }
  }
  return true;
}
