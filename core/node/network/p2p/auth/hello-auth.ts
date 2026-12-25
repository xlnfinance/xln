import * as secp256k1 from '@noble/secp256k1';
import { recoverAddressFromDigestSignature, signDigest } from '../../../../account/crypto';
import {
  hashHelloMessage,
  hashRuntimeWsFrame,
  macRuntimeWsFrame,
  runtimeWsMacEquals,
  type RuntimeWsAuth,
  type RuntimeWsMessage,
} from '../ws-protocol';

/**
 * Admits exactly the signatures Rust `verify_peer_signature` admits: an optional
 * 0x, exactly 65 bytes of hex, recovery byte 0/1/27/28. The digest is already
 * canonical, so it is not prehashed again.
 */
const recoverHelloAddress = (digestHex: string, signatureHex: string): string => {
  const body = signatureHex.startsWith('0x') ? signatureHex.slice(2) : signatureHex;
  if (!/^[0-9a-f]{130}$/i.test(body)) throw new Error('Signature must be 65 bytes of hex');
  const bytes = Buffer.from(body, 'hex');
  const v = bytes.readUInt8(64);
  const recovery = v === 0 || v === 1 ? v : v === 27 || v === 28 ? v - 27 : -1;
  const compact = bytes.subarray(0, 64);
  // Strict EIP-2 low-S prevents malleable P2P hello/frame signatures.
  try {
    if (secp256k1.Signature.fromBytes(compact, 'compact').hasHighS()) {
      throw new Error('Signature must use canonical low-s');
    }
  } catch (error) {
    throw error instanceof Error ? error : new Error('Signature is invalid');
  }
  const recovered = recoverAddressFromDigestSignature(Buffer.from(digestHex.slice(2), 'hex'), compact, recovery);
  if (!recovered) throw new Error('Signature does not recover');
  return recovered;
};

export const verifyHelloAuth = (
  runtimeId: string,
  encryptionPubKey: string,
  auth: RuntimeWsAuth | undefined,
  maxSkewMs: number,
  audience: string,
  sessionPubKey?: string,
): string | null => {
  if (!auth?.nonce || !auth.signature || !auth.timestamp) {
    return 'Missing auth fields';
  }
  // Verification must be observational. A process-global monotonic verifier
  // clock lets a burst of invalid frames advance time and reject honest peers.
  const nowTs = Date.now();
  if (Math.abs(nowTs - auth.timestamp) > maxSkewMs) {
    return `Hello timestamp skew too large (${nowTs - auth.timestamp}ms)`;
  }
  const digest = hashHelloMessage(runtimeId, encryptionPubKey, auth.timestamp, auth.nonce, audience, sessionPubKey);
  let recovered: string;
  try {
    recovered = recoverHelloAddress(digest, auth.signature);
  } catch (error) {
    return `Hello signature invalid: ${(error as Error).message}`;
  }
  if (recovered.toLowerCase() !== runtimeId.toLowerCase()) {
    return 'Hello signature does not match runtimeId';
  }
  return null;
};

export const buildRuntimeWsSessionAuth = (params: Readonly<{
  message: RuntimeWsMessage;
  audience: string;
  nonce: string;
  timestamp: number;
  sessionMacKey?: Uint8Array;
  seed: string | Uint8Array;
  signerId: string;
}>): RuntimeWsAuth =>
  params.sessionMacKey
    ? {
        nonce: params.nonce,
        timestamp: params.timestamp,
        mac: macRuntimeWsFrame(
          params.sessionMacKey,
          params.message,
          params.audience,
          params.nonce,
          params.timestamp,
        ),
      }
    : {
        nonce: params.nonce,
        timestamp: params.timestamp,
        signature: signDigest(
          params.seed,
          params.signerId,
          hashRuntimeWsFrame(params.message, params.audience, params.nonce, params.timestamp),
        ),
      };

export const verifyRuntimeWsFrameAuth = (
  runtimeId: string,
  message: RuntimeWsMessage,
  auth: RuntimeWsAuth | undefined,
  audience: string,
  nonce: string,
  lastTimestamp: number,
  sessionMacKey?: Uint8Array,
): string | null => {
  if (!auth || auth.nonce !== nonce || !Number.isSafeInteger(auth.timestamp)) {
    return 'Missing or invalid session frame auth';
  }
  if (sessionMacKey) {
    // Session established: the peer's ephemeral key was bound by its hello
    // signature, so an HMAC under the derived direction key authenticates the
    // frame as that runtime. A signature on a session frame is not accepted
    // (one authenticator per session keeps the replay window single).
    if (!auth.mac || auth.signature) return 'Session frame requires mac auth';
    const expected = macRuntimeWsFrame(sessionMacKey, message, audience, nonce, auth.timestamp);
    if (!runtimeWsMacEquals(expected, auth.mac.toLowerCase().replace('0x', ''))) {
      return 'Frame mac does not match session key';
    }
  } else {
    if (!auth.signature) return 'Missing or invalid session frame auth';
    let recovered: string;
    try {
      recovered = recoverHelloAddress(
        hashRuntimeWsFrame(message, audience, nonce, auth.timestamp),
        auth.signature,
      );
    } catch (error) {
      return `Frame signature invalid: ${(error as Error).message}`;
    }
    if (recovered !== runtimeId.toLowerCase()) return 'Frame signature does not match session runtimeId';
  }
  // Hello freshness prevents old sessions. After that, the single-use nonce,
  // ordered socket and signed per-session counter are sufficient: consulting
  // wall time here lets clock jumps or a busy peer reject an otherwise valid
  // authenticated session. Equality would replay the exact frame.
  return auth.timestamp > lastTimestamp ? null : 'Session frame replay or reordering';
};
