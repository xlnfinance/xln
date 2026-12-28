/**
 * P2P Encryption Layer (2019-style NaCl box approach)
 *
 * Uses X25519 + AES-256-GCM for message encryption.
 * Derives encryption keypair directly from seed (same as 2019 version).
 *
 * Wire format: ephemeralPub (32) + nonce (12) + ciphertext (data + 16 tag)
 */

import { clampX25519Scalar, x25519PublicKey, x25519RandomSecretKey, x25519SharedSecret } from './fast/fast-x25519';
export { x25519SharedSecret } from './fast/fast-x25519';
import { aead } from './fast/fast-aead';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { packTransportValue, unpackTransportValue } from '../serialization/binary-codec';

const SEALED_BOX_INFO = new TextEncoder().encode('xln-p2p-sealed-box-v2');

// Bind the AES-256-GCM key to both ECDH endpoints through HKDF-SHA256 instead
// of feeding raw X25519 coordinates directly into AEAD.
function deriveSealedBoxKey(
  sharedSecret: Uint8Array,
  ephemeralPub: Uint8Array,
  recipientPubKey: Uint8Array,
): Uint8Array {
  return hkdf(sha256, sharedSecret, concatBytes(ephemeralPub, recipientPubKey), SEALED_BOX_INFO, 32);
}

export type P2PKeyPair = {
  publicKey: Uint8Array;  // 32 bytes
  privateKey: Uint8Array; // 32 bytes
};

/**
 * Derive X25519 keypair from seed (like 2019: nacl.box.keyPair.fromSecretKey)
 * The seed is hashed to get a valid 32-byte X25519 private key.
 */
export function deriveEncryptionKeyPair(seed: Uint8Array | string): P2PKeyPair {
  const seedBytes = typeof seed === 'string' ? new TextEncoder().encode(seed) : seed;
  const domain = new TextEncoder().encode('xln-p2p-encryption-v1');
  const privateKey = clampX25519Scalar(sha256(concatBytes(domain, seedBytes)));
  return { publicKey: x25519PublicKey(privateKey), privateKey };
}

/**
 * Seal a transport value for a recipient (ephemeral sender ECDH + AES-256-GCM).
 * Per-message ephemeral sender keys ensure unique ciphertexts; receiver forward
 * secrecy requires ephemeral session keys (direct runtime transport).
 * Plaintext is MessagePack (exact bigint/bytes round trip), never JSON text;
 * the ciphertext travels as raw bytes inside the MessagePack ws envelope.
 */
export function encryptPayload(data: unknown, recipientPubKey: Uint8Array): Uint8Array {
  const { privateKey, publicKey } = generateEphemeralKeyPair();
  const key = deriveSealedBoxKey(x25519SharedSecret(privateKey, recipientPubKey), publicKey, recipientPubKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  return concatBytes(publicKey, nonce, aead(key, nonce).encrypt(packTransportValue(data)));
}

export function decryptPayload(encrypted: Uint8Array, privateKey: Uint8Array): unknown {
  if (encrypted.length < 44 + 16) throw new Error('P2P_DECRYPT_ERROR: Message too short');
  // Zero-copy views via subarray
  const ephemeralPub = encrypted.subarray(0, 32);
  const key = deriveSealedBoxKey(x25519SharedSecret(privateKey, ephemeralPub), ephemeralPub, x25519PublicKey(privateKey));
  return unpackTransportValue(aead(key, encrypted.subarray(32, 44)).decrypt(encrypted.subarray(44)));
}

/** Fresh ephemeral X25519 keypair for one transport session. */
export function generateEphemeralKeyPair(): P2PKeyPair {
  const privateKey = x25519RandomSecretKey();
  return { privateKey, publicKey: x25519PublicKey(privateKey) };
}

const sessionNonce = (seq: number): Uint8Array => {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('P2P_SESSION_SEQ_INVALID');
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setUint32(4, Math.floor(seq / 0x1_0000_0000));
  new DataView(nonce.buffer).setUint32(8, seq >>> 0);
  return nonce;
};

/**
 * Seal a transport value under a per-session key with a counter nonce. The
 * caller owns the counter (one direction, strictly increasing, never reused
 * per key). Wire format: ciphertext (data + 16 tag) as raw bytes.
 */
export function encryptSessionPayload(data: unknown, key: Uint8Array, seq: number): Uint8Array {
  return aead(key, sessionNonce(seq)).encrypt(packTransportValue(data));
}

export function decryptSessionPayload(ciphertext: Uint8Array, key: Uint8Array, seq: number): unknown {
  if (ciphertext.length < 16) throw new Error('P2P_DECRYPT_ERROR: Message too short');
  return unpackTransportValue(aead(key, sessionNonce(seq)).decrypt(ciphertext));
}

export function pubKeyToHex(pubKey: Uint8Array): string {
  return `0x${bytesToHex(pubKey)}`;
}

export function hexToPubKey(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error(`P2P_INVALID_PUBKEY: Expected 64 hex chars, got ${clean.length}`);
  }
  return hexToBytes(clean);
}
