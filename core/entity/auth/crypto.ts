import { pubKeyToHex } from '../../protocol/crypto/p2p-crypto';
import { x25519PublicKey } from '../../protocol/crypto/fast/fast-x25519';
import { getBytes } from 'ethers';
import type { EntityRuntimeContext } from '../runtime-context';

const formatLabel = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'object' && value !== null) return Object.prototype.toString.call(value);
  return String(value);
};

const entityEncryptionKeyId = (entityId: string): string => {
  if (typeof entityId !== 'string' || entityId.trim().length === 0) {
    throw new Error(`ENTITY_ENCRYPTION_ENTITY_ID_INVALID:entity=${formatLabel(entityId)}`);
  }
  return entityId.trim().toLowerCase();
};

const normalizePrivateKey = (privateKey: string, entityId: string): string => {
  if (typeof privateKey !== 'string') {
    throw new Error(`ENTITY_ENCRYPTION_PRIVATE_KEY_INVALID:entity=${formatLabel(entityId)}`);
  }
  const normalized = privateKey.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized) || /^0x0{64}$/.test(normalized)) {
    throw new Error(`ENTITY_ENCRYPTION_PRIVATE_KEY_INVALID:entity=${formatLabel(entityId)}`);
  }
  return normalized;
};

/**
 * Resolve a validator-local encryption secret from Runtime infrastructure.
 *
 * A local signer may deterministically rederive a missing cache entry. Remote
 * replica data can never supply this value: accepting a peer/WAL copy would
 * turn untrusted machine state into local key authority.
 */
export const requireEntityEncryptionPrivateKey = (
  env: EntityRuntimeContext,
  entityId: string,
): string => {
  const keyId = entityEncryptionKeyId(entityId);
  if (typeof env !== 'object' || env === null) {
    throw new Error(`ENTITY_ENCRYPTION_PRIVATE_KEY_UNAVAILABLE:entity=${keyId}`);
  }
  const keyMap = env.infrastructure?.entityEncryptionPrivateKeys;
  const cached = keyMap instanceof Map ? keyMap.get(keyId) : undefined;
  if (cached !== undefined) return normalizePrivateKey(cached, keyId);
  throw new Error(`ENTITY_ENCRYPTION_PRIVATE_KEY_UNAVAILABLE:entity=${keyId}`);
};

/** Install owner-custodied Entity key material into process-local infrastructure. */
export const deriveEntityEncryptionPublicKey = (privateKey: string, entityId: string): string => {
  const keyId = entityEncryptionKeyId(entityId);
  const normalizedPrivateKey = normalizePrivateKey(privateKey, keyId);
  return pubKeyToHex(x25519PublicKey(getBytes(normalizedPrivateKey))).toLowerCase();
};

export const provisionEntityEncryptionKey = (
  env: EntityRuntimeContext,
  entityId: string,
  privateKey: string,
): string => {
  const keyId = entityEncryptionKeyId(entityId);
  if (typeof env !== 'object' || env === null) {
    throw new Error(`ENTITY_ENCRYPTION_ENV_INVALID:entity=${keyId}`);
  }
  const normalizedPrivateKey = normalizePrivateKey(privateKey, keyId);
  const existingRaw = env.infrastructure?.entityEncryptionPrivateKeys instanceof Map
    ? env.infrastructure.entityEncryptionPrivateKeys.get(keyId)
    : undefined;
  if (existingRaw !== undefined) {
    const existing = normalizePrivateKey(existingRaw, keyId);
    if (existing !== normalizedPrivateKey) {
      throw new Error(`ENTITY_ENCRYPTION_KEY_CONFLICT:entity=${keyId}`);
    }
  }
  const publicKey = deriveEntityEncryptionPublicKey(normalizedPrivateKey, entityId);
  env.infrastructure ??= {};
  env.infrastructure.entityEncryptionPrivateKeys ??= new Map();
  env.infrastructure.entityEncryptionPrivateKeys.set(keyId, normalizedPrivateKey);
  return publicKey;
};

export const assertLocalEntityCryptoKeys = (env: EntityRuntimeContext): void => {
  for (const replica of env.state.eReplicas.values()) {
    const privateKey = requireEntityEncryptionPrivateKey(env, replica.entityId);
    const publicKey = provisionEntityEncryptionKey(env, replica.entityId, privateKey);
    if (publicKey !== replica.state.entityEncryptionPublicKey) {
      throw new Error(`ENTITY_CRYPTO_KEY_MISMATCH:entity=${replica.entityId}`);
    }
  }
};
