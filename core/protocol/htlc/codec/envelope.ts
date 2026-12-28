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
import { writeHexBytes } from '../../../support/bytes/hex-bytes';
import { HTLC, resolveHtlcTimingProfile } from '../../../config/constants';
import { encryptOpaqueHtlcBytes, type OpaqueHtlcCiphertext } from '../multi-recipient';
import { encodeOnionLayer, type DecodedOnionLayer } from './onion';
import { routeHasLoop } from '../utils';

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
  const prefixed = /^0x/i.test(hex) ? hex : `0x${hex}`;
  if (prefixed.length !== 2 + length * 2 || !writeHexBytes(out, offset, prefixed)) throw new Error(`${code}:${hex}`);
  return offset + length;
};

const writeUint64 = (view: DataView, offset: number, value: number, code: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${code}:${String(value)}`);
  view.setBigUint64(offset, BigInt(value), false);
  return offset + 8;
};

const writeUint256 = (view: DataView, offset: number, value: bigint, code: string): number => {
  if (value < 0n || value >= 1n << 256n) throw new Error(`${code}:${String(value)}`);
  // setBigUint64 writes the low 64 bits of each shifted word in big-endian order.
  view.setBigUint64(offset, value >> 192n, false);
  view.setBigUint64(offset + 8, value >> 128n, false);
  view.setBigUint64(offset + 16, value >> 64n, false);
  view.setBigUint64(offset + 24, value, false);
  return offset + 32;
};

/**
 * AAD binding of one onion layer to its lock. Fixed binary layout (every
 * field width-prefixed by type), hashed once; the JSON form it replaces was
 * rendered on every materialization of every inbound lock.
 */
export const computeHtlcEnvelopeContextHash = (context: HtlcEnvelopeContext): string => {
  const out = new Uint8Array(CONTEXT_PREIMAGE_BYTES);
  const view = new DataView(out.buffer);
  out.set(CONTEXT_DOMAIN, 0);
  let offset = CONTEXT_DOMAIN.length;
  offset = writeHex(out, offset, context.fromEntityId.toLowerCase(), 32, 'HTLC_CONTEXT_FROM_INVALID');
  offset = writeHex(out, offset, context.toEntityId.toLowerCase(), 32, 'HTLC_CONTEXT_TO_INVALID');
  offset = writeUint64(view, offset, context.domain.chainId, 'HTLC_CONTEXT_CHAIN_INVALID');
  offset = writeHex(out, offset, context.domain.depositoryAddress.toLowerCase(), 20, 'HTLC_CONTEXT_DEPOSITORY_INVALID');
  offset = writeHex(out, offset, context.hashlock.toLowerCase(), 32, 'HTLC_CONTEXT_HASHLOCK_INVALID');
  offset = writeUint64(view, offset, context.tokenId, 'HTLC_CONTEXT_TOKEN_INVALID');
  offset = writeUint256(view, offset, context.amount, 'HTLC_CONTEXT_AMOUNT_INVALID');
  offset = writeUint256(view, offset, context.timelock, 'HTLC_CONTEXT_TIMELOCK_INVALID');
  offset = writeUint64(view, offset, context.revealBeforeHeight, 'HTLC_CONTEXT_REVEAL_INVALID');
  if (offset !== CONTEXT_PREIMAGE_BYTES) throw new Error('HTLC_CONTEXT_PREIMAGE_LENGTH');
  return keccakBytesHash(out);
};

const contextAt = (
  route: string[],
  hopIndex: number,
  binding: HtlcEnvelopeBinding,
  hopForwardAmounts: Map<string, bigint>,
  hopAccountDomains: readonly HtlcEnvelopeContext['domain'][],
): HtlcEnvelopeContext => {
  const fromEntityId = route[hopIndex - 1];
  const toEntityId = route[hopIndex];
  const domain = hopAccountDomains[hopIndex - 1];
  if (!fromEntityId || !toEntityId) throw new Error(`Missing Entity hop for index ${hopIndex}`);
  if (!domain) throw new Error(`Missing Account domain for hop ${hopIndex}`);
  const amount = hopIndex === 1 ? binding.senderLockAmount : hopForwardAmounts.get(fromEntityId);
  if (amount === undefined) throw new Error(`Missing inbound amount for route hop ${hopIndex}`);
  const timelock =
    binding.timelock - BigInt(hopIndex - 1) * BigInt(resolveHtlcTimingProfile(binding.chainId).minTimelockDeltaMs);
  const revealBeforeHeight =
    binding.revealBeforeHeight - (hopIndex - 1) * paymentRevealHeightDeltaBlocks(binding.blockTimeMs, binding.chainId);
  if (timelock <= 0n || !Number.isSafeInteger(revealBeforeHeight) || revealBeforeHeight <= 0) {
    throw new Error('HTLC_ENVELOPE_BINDING_DEADLINE_INVALID');
  }
  const { hashlock, tokenId } = binding;
  return { fromEntityId, toEntityId, domain, hashlock, tokenId, amount, timelock, revealBeforeHeight };
};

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

  const lastHop = route.length - 1; // Exclude sender
  if (lastHop > HTLC.MAX_HOPS) {
    throw new Error(`Route too long: ${lastHop} hops > MAX_HOPS (${HTLC.MAX_HOPS})`);
  }

  // Privacy routes may pay the sender itself, with unique intermediate hops.
  const hops = route.map(entity => entity.toLowerCase());
  if (routeHasLoop(hops)) throw new Error(`Route contains loops: ${hops.join(',')}`);
  if (!entityEncryptionPublicKeys || !hopAccountDomains || !hopForwardAmounts || !binding || !ephemeralPrivateKeyAt) {
    throw new Error('Onion envelope encryption requires Entity keys, aligned Account domains, amounts, lock binding, and proposer entropy');
  }
  if (hopAccountDomains.length !== lastHop) throw new Error('HTLC_ACCOUNT_DOMAIN_COUNT_MISMATCH');
  const publicKeys = new Map(Array.from(entityEncryptionPublicKeys, ([key, value]) => [key.toLowerCase(), value]));
  const forwardAmounts = new Map(Array.from(hopForwardAmounts, ([key, value]) => [key.toLowerCase(), value]));

  // Innermost layer first, then one wrap per hop outward. The preimage is only
  // inside the final recipient's layer. No intermediary can learn it before the
  // recipient proposes the downstream Account resolution; upstream propagation
  // begins only after that resolution is durably committed.
  const sealFor = (hopIndex: number, layer: DecodedOnionLayer): OpaqueHtlcCiphertext => {
    const hop = hops[hopIndex] ?? '';
    const publicKey = publicKeys.get(hop);
    if (!publicKey) {
      throw new Error(`Missing Entity encryption key for ${hopIndex === lastHop ? 'final recipient' : 'hop'} ${hop}`);
    }
    return encryptOpaqueHtlcBytes(
      encodeOnionLayer(layer),
      publicKey,
      computeHtlcEnvelopeContextHash(contextAt(hops, hopIndex, binding, forwardAmounts, hopAccountDomains)),
      ephemeralPrivateKeyAt(hopIndex),
    );
  };
  let envelope = sealFor(lastHop, {
    finalRecipient: true,
    secret,
    ...(description ? { description } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  });
  for (let hopIndex = lastHop - 1; hopIndex >= 1; hopIndex -= 1) {
    const nextHop = hops[hopIndex + 1] ?? '';
    const forwardAmount = forwardAmounts.get(hops[hopIndex] ?? '');
    if (forwardAmount === undefined) throw new Error(`Missing forward amount for route hop ${hops[hopIndex]}`);
    envelope = sealFor(hopIndex, { nextHop, innerEnvelope: envelope, forwardAmount: forwardAmount.toString() });
  }
  return envelope;
}
