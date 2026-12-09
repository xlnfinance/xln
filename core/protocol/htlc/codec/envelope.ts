import { paymentRevealHeightDeltaBlocks } from '../../../types/finance/payment';
/**
 * HTLC Onion Envelope Types
 * Privacy-preserving routing: each node only knows previous/next hop
 *
 * Reference:
 * - 2024 Channel.ts onion routing
 * - 2019 encrypted envelope pattern
 *
 * Design:
 * - Alice creates layered envelopes (innermost = Bob, outermost = Hub1)
 * - Each hop unwraps one layer, forwards innerEnvelope to next hop
 * - Final recipient sees finalRecipient=true, extracts secret
 *
 * Each layer is encrypted once to the receiving Entity's shared public key.
 * Every validator replica holds the same Entity private key in BrainVault;
 * Account payment data contains no validator or board material.
 */

import { keccakBytesHash } from '../../crypto/keccak-text';
import { hexToBytes } from '../../../support/bytes/hex-bytes';
import { HTLC, LIMITS, resolveHtlcTimingProfile } from '../../../config/constants';
import { safeStringify } from '../../serialization';
import { encryptOpaqueHtlcBytes, type OpaqueHtlcCiphertext } from '../multi-recipient';
import { decodeOnionLayer, encodeOnionLayer, type DecodedOnionLayer } from './onion';

const MAX_ENVELOPE_SERIALIZED_BYTES = LIMITS.MAX_FRAME_SIZE_BYTES;

export type HtlcEnvelopeBinding = Readonly<{
  hashlock: string;
  tokenId: number;
  senderLockAmount: bigint;
  blockTimeMs: number | undefined;
  chainId?: number | undefined;
  timelock: bigint;
  revealBeforeHeight: number;
}>;

export type HtlcEnvelopeContext = Readonly<{
  fromEntityId: string;
  toEntityId: string;
  domain: Readonly<{ chainId: number; depositoryAddress: string }>;
  hashlock: string;
  tokenId: number;
  amount: bigint;
  timelock: bigint;
  revealBeforeHeight: number;
}>;

const CONTEXT_DOMAIN = new TextEncoder().encode('xln:htlc-envelope-context:binary');
const CONTEXT_PREIMAGE_BYTES = CONTEXT_DOMAIN.length + 32 + 32 + 8 + 20 + 32 + 8 + 32 + 32 + 8;

const writeHex = (out: Uint8Array, offset: number, hex: string, length: number, code: string): number => {
  if (typeof hex !== 'string') throw new Error(`${code}:non-string`);
  const normalized = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (normalized.length !== length * 2 || !/^[0-9a-fA-F]+$/.test(normalized)) throw new Error(`${code}:${hex}`);
  const bytes = hexToBytes(`0x${normalized}`);
  out.set(bytes, offset);
  return offset + length;
};

const writeUint64 = (out: Uint8Array, offset: number, value: number, code: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${code}:${typeof value === 'symbol' ? value.toString() : String(value)}`);
  new DataView(out.buffer, out.byteOffset).setBigUint64(offset, BigInt(value));
  return offset + 8;
};

const writeUint256 = (out: Uint8Array, offset: number, value: bigint, code: string): number => {
  if (typeof value !== 'bigint' || value < 0n || value >= 1n << 256n) throw new Error(`${code}:${typeof value === 'symbol' ? value.toString() : String(value)}`);
  let remaining = value;
  for (let index = 31; index >= 0; index -= 1) {
    out[offset + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return offset + 32;
};

/**
 * AAD binding of one onion layer to its lock. Fixed binary layout (every
 * field width-prefixed by type), hashed once; the JSON form it replaces was
 * rendered on every materialization of every inbound lock.
 */
export const computeHtlcEnvelopeContextHash = (context: HtlcEnvelopeContext): string => {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) {
    throw new Error('HTLC_CONTEXT_INVALID');
  }
  if (typeof context.domain !== 'object' || context.domain === null || Array.isArray(context.domain)) {
    throw new Error('HTLC_CONTEXT_DOMAIN_INVALID');
  }
  const out = new Uint8Array(CONTEXT_PREIMAGE_BYTES);
  out.set(CONTEXT_DOMAIN, 0);
  let offset = CONTEXT_DOMAIN.length;
  offset = writeHex(out, offset, typeof context.fromEntityId === 'string' ? context.fromEntityId.toLowerCase() : (context.fromEntityId as string), 32, 'HTLC_CONTEXT_FROM_INVALID');
  offset = writeHex(out, offset, typeof context.toEntityId === 'string' ? context.toEntityId.toLowerCase() : (context.toEntityId as string), 32, 'HTLC_CONTEXT_TO_INVALID');
  offset = writeUint64(out, offset, context.domain.chainId, 'HTLC_CONTEXT_CHAIN_INVALID');
  offset = writeHex(out, offset, typeof context.domain.depositoryAddress === 'string' ? context.domain.depositoryAddress.toLowerCase() : (context.domain.depositoryAddress as string), 20, 'HTLC_CONTEXT_DEPOSITORY_INVALID');
  offset = writeHex(out, offset, typeof context.hashlock === 'string' ? context.hashlock.toLowerCase() : (context.hashlock as string), 32, 'HTLC_CONTEXT_HASHLOCK_INVALID');
  offset = writeUint64(out, offset, context.tokenId, 'HTLC_CONTEXT_TOKEN_INVALID');
  offset = writeUint256(out, offset, context.amount, 'HTLC_CONTEXT_AMOUNT_INVALID');
  offset = writeUint256(out, offset, context.timelock, 'HTLC_CONTEXT_TIMELOCK_INVALID');
  offset = writeUint64(out, offset, context.revealBeforeHeight, 'HTLC_CONTEXT_REVEAL_INVALID');
  if (offset !== CONTEXT_PREIMAGE_BYTES) throw new Error('HTLC_CONTEXT_PREIMAGE_LENGTH');
  return keccakBytesHash(out);
};

const inboundAmountAt = (
  route: string[],
  hopIndex: number,
  senderLockAmount: bigint,
  hopForwardAmounts: Map<string, bigint>,
): bigint => {
  if (hopIndex === 1) return senderLockAmount;
  const previousHop = route[hopIndex - 1];
  const amount = previousHop ? hopForwardAmounts.get(previousHop) : undefined;
  if (amount === undefined) throw new Error(`Missing inbound amount for route hop ${hopIndex}`);
  return amount;
};

const contextAt = (
  route: string[],
  hopIndex: number,
  binding: HtlcEnvelopeBinding,
  hopForwardAmounts: Map<string, bigint>,
  hopAccountDomains: readonly Readonly<{ chainId: number; depositoryAddress: string }>[],
): HtlcEnvelopeContext => ({
  fromEntityId: route[hopIndex - 1]!,
  toEntityId: route[hopIndex]!,
  domain: hopAccountDomains[hopIndex - 1] ?? (() => { throw new Error(`Missing Account domain for hop ${hopIndex}`); })(),
  hashlock: binding.hashlock,
  tokenId: binding.tokenId,
  amount: inboundAmountAt(route, hopIndex, binding.senderLockAmount, hopForwardAmounts),
  timelock: binding.timelock - BigInt(hopIndex - 1) * BigInt(resolveHtlcTimingProfile(binding.chainId).minTimelockDeltaMs),
  revealBeforeHeight: binding.revealBeforeHeight
    - (hopIndex - 1) * paymentRevealHeightDeltaBlocks(binding.blockTimeMs, binding.chainId),
});

/**
 * Create layered onion envelopes from route
 *
 * Example (encrypted):
 *   route = [alice, hub1, hub2, bob]
 *   secret = "my_secret_preimage"
 *
 * Returns envelope for hub1 (first hop after Alice):
 * {
 *   nextHop: hub2,
 *   innerEnvelope: "base64_encrypted_payload_for_hub2"
 * }
 *
 * Build order (innermost to outermost):
 * 1. Bob's envelope: {finalRecipient: true, secret}
 * 2. Encrypt for Bob, wrap in Hub2's layer
 * 3. Encrypt for Hub2, wrap in Hub1's layer
 *
 * @param route - Full path [sender, hop1, hop2, ..., recipient]
 * @param secret - Preimage for final recipient
 * @param entityManifests - Complete certified validator key manifest per receiving Entity
 * @param crypto - Content/wrapping crypto provider
 * @returns Outermost envelope (for first hop)
 */
export async function createOnionEnvelopes(
  route: string[],
  secret: string,
  entityEncryptionPublicKeys?: ReadonlyMap<string, string>,
  hopAccountDomains?: readonly Readonly<{ chainId: number; depositoryAddress: string }>[],
  hopForwardAmounts?: Map<string, bigint>,
  description?: string,
  startedAtMs?: number,
  binding?: HtlcEnvelopeBinding,
  ephemeralPrivateKeyAt?: (hopIndex: number) => string,
): Promise<OpaqueHtlcCiphertext> {
  if (route.length < 2) {
    throw new Error('Route must have at least sender and recipient');
  }

  const numHops = route.length - 1; // Exclude sender

  if (numHops > HTLC.MAX_HOPS) {
    throw new Error(`Route too long: ${numHops} hops > MAX_HOPS (${HTLC.MAX_HOPS})`);
  }

  // MEDIUM-8: Detect loops (duplicate entities in route)
  // Allow exactly one special case for privacy routes:
  // - sender === recipient (self-pay), with unique intermediate hops.
  const uniqueEntities = new Set(route);
  const isSelfRoute = route[0] === route[route.length - 1];
  if (isSelfRoute) {
    const intermediates = route.slice(1, -1);
    if (intermediates.length < 2) {
      throw new Error('Self-pay route must include at least 2 intermediate entities');
    }
    const uniqueIntermediates = new Set(intermediates);
    const expectedUnique = route.length - 1; // all unique except sender repeated at end
    const hasOnlyAllowedRepeat = uniqueEntities.size === expectedUnique;
    const hasDuplicateIntermediates = uniqueIntermediates.size !== intermediates.length;
    if (!hasOnlyAllowedRepeat || hasDuplicateIntermediates) {
      throw new Error(`Route contains invalid self-loop duplicates`);
    }
  } else if (uniqueEntities.size !== route.length) {
    throw new Error(`Route contains loops: ${route.length} entities but only ${uniqueEntities.size} unique`);
  }
  if (!entityEncryptionPublicKeys || !hopAccountDomains || !hopForwardAmounts || !binding || !ephemeralPrivateKeyAt) {
    throw new Error('Onion envelope encryption requires Entity keys, aligned Account domains, amounts, lock binding, and proposer entropy');
  }
  if (hopAccountDomains.length !== route.length - 1) throw new Error('HTLC_ACCOUNT_DOMAIN_COUNT_MISMATCH');

  // Build onion layers (2024 User.ts pattern: encrypt innermost first, wrap outward)
  // Encrypt the preimage only inside the final recipient's onion layer. No
  // intermediary can learn it before the recipient proposes the downstream
  // Account resolution; upstream propagation begins only after that resolution
  // is durably committed.
  const finalRecipient = route[route.length - 1];
  if (!finalRecipient) {
    throw new Error('Route must have at least one recipient');
  }
  const finalPublicKey = entityEncryptionPublicKeys.get(finalRecipient);
  if (!finalPublicKey) {
    throw new Error(`Missing Entity encryption key for final recipient ${finalRecipient}`);
  }
  const finalPayload = encodeOnionLayer({
    finalRecipient: true,
    secret,
    ...(description ? { description } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  });
  let encryptedBlob = encryptOpaqueHtlcBytes(
    finalPayload,
    finalPublicKey,
    computeHtlcEnvelopeContextHash(contextAt(route, route.length - 1, binding, hopForwardAmounts, hopAccountDomains)),
    ephemeralPrivateKeyAt(route.length - 1),
  );

  // Step 2: Wrap each hop's layer (from final backwards to first)
  // Each hop encrypts: {nextHop: X, encryptedBlob: Y} FOR themselves
  // Route [Alice, Hub1, Hub2, Bob]:
  // - i=2 (Hub2): encrypt {nextHop: Bob, innerEnvelope: <enc for Bob>} FOR Hub2
  // - i=1 (Hub1): encrypt {nextHop: Hub2, innerEnvelope: <enc for Hub2>} FOR Hub1
  for (let i = route.length - 2; i >= 1; i--) {
    const currentHop = route[i];
    const nextHop = route[i + 1];

    if (!currentHop || !nextHop) {
      throw new Error(`Invalid route segment at index ${i}`);
    }

    const forwardAmount = hopForwardAmounts.get(currentHop);
    if (forwardAmount === undefined) {
      throw new Error(`Missing forward amount for route hop ${currentHop}`);
    }
    const layerPayload = encodeOnionLayer({
      nextHop,
      innerEnvelope: encryptedBlob,
      forwardAmount: forwardAmount.toString(),
    });

    const currentHopPublicKey = entityEncryptionPublicKeys.get(currentHop);
    if (!currentHopPublicKey) {
      throw new Error(`Missing Entity encryption key for hop ${currentHop}`);
    }
    encryptedBlob = encryptOpaqueHtlcBytes(
      layerPayload,
      currentHopPublicKey,
      computeHtlcEnvelopeContextHash(contextAt(route, i, binding, hopForwardAmounts, hopAccountDomains)),
      ephemeralPrivateKeyAt(i),
    );
  }

  return encryptedBlob;
}

/**
 * Unwrap one layer of onion envelope
 *
 * @param encoded - canonical length-delimited binary layer
 * @returns Parsed envelope
 */
export function unwrapEnvelope(encoded: Uint8Array): DecodedOnionLayer {
  try {
    return decodeOnionLayer(encoded);
  } catch (e) {
    throw new Error(`Failed to unwrap envelope: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Validate envelope structure
 *
 * @param envelope - Envelope to validate
 * @returns true if valid, throws if invalid
 */
export function validateEnvelope(envelope: DecodedOnionLayer): boolean {
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    throw new Error('Envelope must be an object');
  }
  const serialized = safeStringify(envelope);
  if (new TextEncoder().encode(serialized).byteLength > MAX_ENVELOPE_SERIALIZED_BYTES) {
    throw new Error(`Envelope exceeds ${MAX_ENVELOPE_SERIALIZED_BYTES} bytes`);
  }
  if (Object.prototype.hasOwnProperty.call(envelope, 'finalRecipient')) {
    if ((envelope as { finalRecipient: unknown }).finalRecipient !== true) {
      throw new Error('Final recipient envelope must set finalRecipient=true');
    }
    const finalEnv = envelope as Extract<DecodedOnionLayer, { finalRecipient: true }>;
    if (typeof finalEnv.secret !== 'string' || !/^0x[0-9a-f]{64}$/.test(finalEnv.secret)) {
      throw new Error('Final recipient envelope must have secret');
    }
    if (finalEnv.description !== undefined && typeof finalEnv.description !== 'string') {
      throw new Error('Final recipient envelope description must be string');
    }
    // UTF-8 bytes, the unit the prepared Entity context and Rust (String::len)
    // enforce. Counting UTF-16 units admitted 256 "€" (768 bytes) here and
    // then halted the recipient when its own prepared context failed validation.
    if (
      finalEnv.description !== undefined
      && new TextEncoder().encode(finalEnv.description).byteLength > LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH
    ) {
      throw new Error(`Envelope description exceeds ${LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH} UTF-8 bytes`);
    }
    if (finalEnv.startedAtMs !== undefined) {
      if (typeof finalEnv.startedAtMs !== 'number' || !Number.isSafeInteger(finalEnv.startedAtMs) || finalEnv.startedAtMs <= 0) {
        throw new Error('Final recipient envelope startedAtMs must be positive safe integer');
      }
    }
  } else {
    const interEnv = envelope as Extract<DecodedOnionLayer, { nextHop: string }>;
    if (typeof interEnv.nextHop !== 'string' || interEnv.nextHop.trim().length === 0) {
      throw new Error('Intermediary envelope must have nextHop');
    }
    if (typeof interEnv.innerEnvelope !== 'object' || interEnv.innerEnvelope === null || Array.isArray(interEnv.innerEnvelope)) {
      throw new Error('Intermediary envelope must have innerEnvelope');
    }
    if (typeof interEnv.forwardAmount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(interEnv.forwardAmount)) {
      throw new Error('Intermediary envelope forwardAmount must be a canonical positive decimal uint256 string');
    }
    const forwardAmount = BigInt(interEnv.forwardAmount);
    if (forwardAmount <= 0n || forwardAmount >= 1n << 256n) {
      throw new Error('Intermediary envelope forwardAmount must be a canonical positive decimal uint256 string');
    }
    if ('secret' in envelope) {
      throw new Error('Intermediary envelope must not have secret (privacy leak!)');
    }
  }
  return true;
}
