import { ethers } from 'ethers';
import * as bip39 from 'bip39';
import { deriveSignerAddressSync } from '../../../../account/crypto';
import { keccakTextHash } from '../../../../protocol/crypto/keccak-text';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../../protocol/serialization';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import {
  assertRuntimeRecoveryBundleAuthenticity,
  computeRuntimeRecoveryBundleHash,
} from './index';
import type {
  EncryptedRuntimeRecoveryBundleV1,
  RuntimeRecoveryBundleV1,
  TowerLastResortPayloadV1,
  TowerEncryptedPayloadV1,
  TowerModeV1,
  TowerReceiptV1,
} from './types';
import { normalizeAccountWatchSeed } from '../../../../protocol/identity/account-watch-seed';
import { hashWatchtowerCounterDisputeHankoPayload } from '../../../../hanko/onchain-domain';

const RECOVERY_LOOKUP_DOMAIN = 'xln:recovery:lookup:v1';
const RECOVERY_ACTION_LOOKUP_DOMAIN = 'xln:recovery:action-lookup:v1';
const RECOVERY_AES_KEY_DOMAIN = 'xln:recovery:key:v1';
const TOWER_WATCH_SEED_PAYLOAD_AES_KEY_DOMAIN = 'xln:tower:watch-seed-payload-key:v1';
const TOWER_APPOINTMENT_DOMAIN = 'xln:tower:appointment:v1';

// Global TextEncoder/TextDecoder: this module is shared with browser wallets,
// where a node:util import resolves to an empty external module.
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toOwnedArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const view = bytes.slice();
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
};

// Per docs/owner-profile.md (2026-12-20): pre-0.2 uses one canonical schema and
// clean-slate testnet with one canonical KDF.
const normalizeRecoverySeed = (runtimeSeed: string): string => {
  const candidate = runtimeSeed.normalize('NFKD').trim().toLowerCase().replace(/\s+/g, ' ');
  return bip39.validateMnemonic(candidate) ? candidate : runtimeSeed;
};

const deriveAesKeyBytes = (runtimeId: string, runtimeSeed: string): Uint8Array =>
  ethers.getBytes(
    ethers.keccak256(
      ethers.toUtf8Bytes(`${RECOVERY_AES_KEY_DOMAIN}|${String(runtimeId).toLowerCase()}|${normalizeRecoverySeed(runtimeSeed)}`),
    ),
  );

const importAesKey = async (runtimeId: string, runtimeSeed: string): Promise<CryptoKey> => {
  return crypto.subtle.importKey(
    'raw',
    toOwnedArrayBuffer(deriveAesKeyBytes(runtimeId, runtimeSeed)),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
};

const gzipBytes = async (bytes: Uint8Array): Promise<Uint8Array | null> => {
  const CompressionStreamCtor = globalThis.CompressionStream;
  if (typeof CompressionStreamCtor !== 'function') return null;
  const stream = new Blob([toOwnedArrayBuffer(bytes)]).stream().pipeThrough(new CompressionStreamCtor('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

const MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES = 256 * 1024 * 1024;
const AES_GCM_IV_BYTES = 12;

const gunzipBytes = async (bytes: Uint8Array): Promise<Uint8Array> => {
  const DecompressionStreamCtor = globalThis.DecompressionStream;
  if (typeof DecompressionStreamCtor !== 'function') {
    throw new Error('RECOVERY_BUNDLE_COMPRESSION_UNSUPPORTED: gzip');
  }
  const stream = new Blob([toOwnedArrayBuffer(bytes)]).stream().pipeThrough(new DecompressionStreamCtor('gzip'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES) {
        await reader.cancel();
        throw new Error(`RECOVERY_BUNDLE_DECOMPRESSED_TOO_LARGE:${total}:${MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const deriveTowerWatchSeedPayloadAesKeyBytes = (watchSeed: string): Uint8Array =>
  ethers.getBytes(
    ethers.keccak256(
      ethers.solidityPacked(
        ['string', 'bytes32'],
        [TOWER_WATCH_SEED_PAYLOAD_AES_KEY_DOMAIN, normalizeAccountWatchSeed(watchSeed, 'TOWER_WATCH_SEED_PAYLOAD')],
      ),
    ),
  );

const importTowerWatchSeedPayloadAesKey = async (watchSeed: string): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    'raw',
    toOwnedArrayBuffer(deriveTowerWatchSeedPayloadAesKeyBytes(watchSeed)),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );

export const encryptTowerPayloadForWatchSeed = async (
  plaintext: string,
  watchSeed: string,
): Promise<string> => {
  const key = await importTowerWatchSeedPayloadAesKey(watchSeed);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext)),
  );
  const encrypted: TowerEncryptedPayloadV1 = {
    version: 1,
    type: 'tower_encrypted_payload',
    alg: 'watch-seed-aes-256-gcm',
    iv: ethers.hexlify(iv),
    ciphertext: ethers.hexlify(ciphertext),
  };
  return serializeTaggedJson(encrypted);
};

export const decryptTowerPayloadWithWatchSeed = async (
  payload: string,
  watchSeed: string,
): Promise<string> => {
  const raw = String(payload || '').trim();
  if (!raw) throw new Error('TOWER_PAYLOAD_EMPTY');
  const parsed = requireBoundaryRecord(
    deserializeTaggedJson(raw),
    'TOWER_PAYLOAD_INVALID',
  );
  requireExactBoundaryKeys(
    parsed,
    ['version', 'type', 'alg', 'iv', 'ciphertext'],
    [],
    'TOWER_PAYLOAD_FIELDS_INVALID',
  );
  if (parsed['type'] !== 'tower_encrypted_payload') {
    throw new Error('TOWER_PAYLOAD_NOT_ENCRYPTED');
  }
  if (parsed['version'] !== 1 || parsed['alg'] !== 'watch-seed-aes-256-gcm') {
    throw new Error('TOWER_PAYLOAD_ENCRYPTION_UNSUPPORTED');
  }
  if (typeof parsed['iv'] !== 'string' || typeof parsed['ciphertext'] !== 'string') {
    throw new Error('TOWER_PAYLOAD_CIPHERTEXT_INVALID');
  }
  const ivBytes = ethers.getBytes(parsed['iv']);
  if (ivBytes.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`TOWER_PAYLOAD_IV_LENGTH_INVALID:${ivBytes.byteLength}`);
  }
  const key = await importTowerWatchSeedPayloadAesKey(watchSeed);
  return decoder.decode(new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toOwnedArrayBuffer(ivBytes) },
      key,
      toOwnedArrayBuffer(ethers.getBytes(parsed['ciphertext'])),
    ),
  ));
};

export const deriveRuntimeRecoveryLookupKey = (runtimeId: string, runtimeSeed: string): string =>
  ethers.keccak256(
    ethers.toUtf8Bytes(`${RECOVERY_LOOKUP_DOMAIN}|${String(runtimeId).toLowerCase()}|${normalizeRecoverySeed(runtimeSeed)}`),
  );

export const deriveRuntimeRecoveryActionLookupKey = (
  runtimeId: string,
  runtimeSeed: string,
  entityId: string,
  counterentity: string,
): string => ethers.keccak256(
  ethers.toUtf8Bytes(
    `${RECOVERY_ACTION_LOOKUP_DOMAIN}|${String(runtimeId).toLowerCase()}|${String(entityId).toLowerCase()}|${String(counterentity).toLowerCase()}|${normalizeRecoverySeed(runtimeSeed)}`,
  ),
);

export const computeTowerLastResortPayloadDigest = (payload: TowerLastResortPayloadV1 | null | undefined): string => {
  if (!payload) return ethers.ZeroHash;
  return keccakTextHash(serializeTaggedJson(payload));
};

/**
 * Bind the exact opaque bytes the tower retains, not only the plaintext bundle
 * hash. Otherwise an intermediary can replace IV/ciphertext/compression while
 * preserving bundleHash and leave the owner with an undecryptable backup.
 */
export const computeEncryptedRuntimeRecoveryEnvelopeHash = (
  bundle: EncryptedRuntimeRecoveryBundleV1,
): string => keccakTextHash(serializeTaggedJson(bundle));

export const buildTowerAppointmentOwnerMessage = (
  runtimeId: string,
  towerMode: TowerModeV1,
  lookupKey: string,
  slot: number,
  bundle: EncryptedRuntimeRecoveryBundleV1,
  signedAt: number,
  lastResortPayload?: TowerLastResortPayloadV1 | null,
): string =>
  `${TOWER_APPOINTMENT_DOMAIN}|${String(runtimeId).toLowerCase()}|${towerMode}|${lookupKey}|${Math.max(0, Math.floor(Number(slot || 0)))}|${computeEncryptedRuntimeRecoveryEnvelopeHash(bundle)}|${Math.max(0, Math.floor(Number(signedAt || 0)))}|${computeTowerLastResortPayloadDigest(lastResortPayload)}`;

/**
 * Canonical tower-signed receipt preimage shared by both watchtower store
 * signing and wallet receipt verification (single source of truth).
 */
export const buildWatchtowerReceiptMessage = (receipt: TowerReceiptV1): string =>
  `xln:watchtower:receipt:v1|${receipt.towerId}|${receipt.lookupKey}|${receipt.runtimeId}|${receipt.height}|${receipt.bundleHash}|${Math.max(0, Math.floor(Number(receipt.sequence || 0)))}|${Math.max(0, Math.floor(Number(receipt.slot || 0)))}|${String(receipt.towerMode || 'blind_backup')}|${Math.max(0, Math.floor(Number(receipt.storedBytes || 0)))}|${Math.max(0, Math.floor(Number(receipt.maxStoredBytes || 0)))}|${Math.max(0, Math.floor(Number(receipt.expiresAt || 0)))}|${receipt.appointmentSequence === null || receipt.appointmentSequence === undefined ? '' : Math.max(0, Math.floor(Number(receipt.appointmentSequence)))}`;

export const computeWatchtowerCounterDisputeAuthorizationHash = (
  chainId: number,
  depositoryAddress: string,
  towerAddress: string,
  entityId: string,
  counterentity: string,
  finalNonce: number,
  finalProofbodyHash: string,
  lastResortWindowSeconds: number,
  appointmentSequence: number,
): string => hashWatchtowerCounterDisputeHankoPayload(
  { chainId, depositoryAddress },
  {
    towerAddress,
    entityId,
    counterentity,
    finalNonce,
    finalProofbodyHash,
    lastResortWindowSeconds,
    appointmentSequence,
  },
);

export const encryptRuntimeRecoveryBundle = async (
  bundle: RuntimeRecoveryBundleV1,
  runtimeSeed: string,
): Promise<EncryptedRuntimeRecoveryBundleV1> => {
  const validated = assertRuntimeRecoveryBundleAuthenticity(bundle, runtimeSeed);
  const trustedRuntimeId = deriveSignerAddressSync(runtimeSeed, '1').toLowerCase();
  const key = await importAesKey(trustedRuntimeId, runtimeSeed);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const rawPlaintext = encoder.encode(serializeTaggedJson(validated));
  const gzippedPlaintext = await gzipBytes(rawPlaintext);
  const plaintext = gzippedPlaintext && gzippedPlaintext.byteLength < rawPlaintext.byteLength
    ? gzippedPlaintext
    : rawPlaintext;
  const compression = plaintext === gzippedPlaintext ? 'gzip' as const : undefined;
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, toOwnedArrayBuffer(plaintext)),
  );
  return {
    version: 1,
    kind: validated.kind ?? 'snapshot',
    runtimeId: validated.runtimeId,
    lookupKey: deriveRuntimeRecoveryLookupKey(validated.runtimeId, runtimeSeed),
    height: validated.runtimeHeight,
    createdAt: validated.createdAt,
    bundleHash: computeRuntimeRecoveryBundleHash(validated),
    ...(validated.baseRuntimeHeight !== undefined ? { baseRuntimeHeight: validated.baseRuntimeHeight } : {}),
    ...(validated.baseCheckpointHash ? { baseCheckpointHash: validated.baseCheckpointHash } : {}),
    iv: ethers.hexlify(iv),
    ciphertext: ethers.hexlify(ciphertext),
    ...(compression ? { compression } : {}),
  };
};

export const decryptRuntimeRecoveryBundle = async (
  encrypted: EncryptedRuntimeRecoveryBundleV1,
  runtimeSeed: string,
  options?: Readonly<{ expectedLookupKey?: string }>,
): Promise<RuntimeRecoveryBundleV1> => {
  if (!encrypted || encrypted.version !== 1) {
    throw new Error(`RECOVERY_BUNDLE_ENCRYPTED_VERSION_UNSUPPORTED: ${String(encrypted?.version ?? 'unknown')}`);
  }
  const trustedRuntimeId = deriveSignerAddressSync(runtimeSeed, '1').toLowerCase();
  if (String(encrypted.runtimeId || '').trim().toLowerCase() !== trustedRuntimeId) {
    throw new Error(
      `RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH:derived=${trustedRuntimeId}:encrypted=${encrypted.runtimeId}`,
    );
  }
  const ivBytes = ethers.getBytes(encrypted.iv);
  if (ivBytes.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`RECOVERY_BUNDLE_IV_LENGTH_INVALID:${ivBytes.byteLength}`);
  }
  if (encrypted.compression !== undefined && encrypted.compression !== 'gzip') {
    throw new Error(`RECOVERY_BUNDLE_COMPRESSION_UNSUPPORTED:${String(encrypted.compression)}`);
  }
  const key = await importAesKey(trustedRuntimeId, runtimeSeed);
  const encryptedPlaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toOwnedArrayBuffer(ivBytes) },
      key,
      toOwnedArrayBuffer(ethers.getBytes(encrypted.ciphertext)),
    ),
  );
  const plaintext = encrypted.compression === 'gzip'
    ? await gunzipBytes(encryptedPlaintext)
    : encryptedPlaintext;
  const parsed = deserializeTaggedJson(decoder.decode(plaintext));
  const validated = assertRuntimeRecoveryBundleAuthenticity(parsed, runtimeSeed, trustedRuntimeId);
  const bundleHash = computeRuntimeRecoveryBundleHash(validated);
  if (bundleHash !== encrypted.bundleHash) {
    throw new Error(`RECOVERY_BUNDLE_HASH_MISMATCH: expected=${encrypted.bundleHash} actual=${bundleHash}`);
  }
  if ((encrypted.kind ?? 'snapshot') !== (validated.kind ?? 'snapshot')) {
    throw new Error(`RECOVERY_BUNDLE_ENVELOPE_KIND_MISMATCH: expected=${validated.kind ?? 'snapshot'} actual=${encrypted.kind ?? 'snapshot'}`);
  }
  if (encrypted.height !== validated.runtimeHeight) {
    throw new Error(`RECOVERY_BUNDLE_ENVELOPE_HEIGHT_MISMATCH: expected=${validated.runtimeHeight} actual=${encrypted.height}`);
  }
  if (encrypted.createdAt !== validated.createdAt) {
    throw new Error(`RECOVERY_BUNDLE_ENVELOPE_CREATED_AT_MISMATCH: expected=${validated.createdAt} actual=${encrypted.createdAt}`);
  }
  if (encrypted.baseRuntimeHeight !== validated.baseRuntimeHeight) {
    throw new Error(
      `RECOVERY_BUNDLE_ENVELOPE_BASE_HEIGHT_MISMATCH: expected=${String(validated.baseRuntimeHeight)} actual=${String(encrypted.baseRuntimeHeight)}`,
    );
  }
  if ((encrypted.baseCheckpointHash ?? undefined) !== (validated.baseCheckpointHash ?? undefined)) {
    throw new Error('RECOVERY_BUNDLE_ENVELOPE_BASE_CHECKPOINT_MISMATCH');
  }
  let expectedLookupKey: string;
  if (options?.expectedLookupKey !== undefined) {
    const normalizedExpected = String(options.expectedLookupKey).trim().toLowerCase();
    if (!normalizedExpected) {
      throw new Error('RECOVERY_LOOKUP_KEY_EXPECTED_INVALID');
    }
    expectedLookupKey = normalizedExpected;
  } else {
    expectedLookupKey = deriveRuntimeRecoveryLookupKey(validated.runtimeId, runtimeSeed).toLowerCase();
  }
  const actualLookupKey = String(encrypted.lookupKey || '').trim().toLowerCase();
  if (expectedLookupKey !== actualLookupKey) {
    throw new Error(`RECOVERY_LOOKUP_KEY_MISMATCH: expected=${expectedLookupKey} actual=${encrypted.lookupKey}`);
  }
  return validated;
};
