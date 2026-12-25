import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import type { RuntimeReplica } from '../../../../runtime/types';
import { hmacSha256 } from '../../../../protocol/crypto/fast/fast-sha256';
import type { RuntimeAdapterAuthLevel, RuntimeAdapterAuthRole } from '../types';

const AUTH_DOMAIN = 'xln-radapter-v1';
const CAPABILITY_PREFIX = 'xlnra1';
const DEFAULT_CAPABILITY_TTL_MS = 60 * 60 * 1_000;
const DEFAULT_CAPABILITY_MAX_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_CAPABILITY_AUDIENCE = 'xln-runtime';
const DEFAULT_CAPABILITY_KEY_ID = 'default';
let registeredRuntimeAdapterAuthSeed: string | null = null;

export type RuntimeAdapterAuthVerification = {
  level: RuntimeAdapterAuthLevel;
  expiresAtMs: number | null;
  audience: string;
  keyId: string;
  tokenId: string;
};

export type RuntimeAdapterCapabilityOptions = {
  audience?: string;
  keyId?: string;
  tokenId?: string;
};

export type RuntimeAdapterAuthVerifyOptions = {
  audience?: string;
  maxTtlMs?: number;
  revokedTokenIds?: ReadonlySet<string>;
};

const normalizeAuthLevel = (role: RuntimeAdapterAuthRole): RuntimeAdapterAuthLevel => {
  if (role === 'read' || role === 'inspect') return 'inspect';
  if (role === 'full' || role === 'admin') return 'admin';
  throw new Error(`RADAPTER_AUTH_ROLE_UNSUPPORTED: ${String(role)}`);
};

const normalizedSeed = (seed: string): string => {
  const normalizedSeed = String(seed || '').trim();
  if (!normalizedSeed) throw new Error('RADAPTER_AUTH_SEED_REQUIRED');
  if (runtimeAdapterStrongAuthSeedRequired()) {
    const minBytes = runtimeAdapterAuthSeedMinBytes();
    if (Buffer.byteLength(normalizedSeed, 'utf8') < minBytes) {
      throw new Error(`RADAPTER_AUTH_SEED_TOO_WEAK: minBytes=${minBytes}`);
    }
  }
  return normalizedSeed;
};

const truthyEnv = (name: string): boolean => {
  const raw = typeof process !== 'undefined' ? String(process.env[name] || '').trim().toLowerCase() : '';
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
};

const runtimeAdapterStrongAuthSeedRequired = (): boolean => {
  const nodeEnv = typeof process !== 'undefined' ? String(process.env['NODE_ENV'] || '').trim().toLowerCase() : '';
  return nodeEnv === 'production' || truthyEnv('XLN_RADAPTER_REQUIRE_STRONG_AUTH_SEED');
};

const runtimeAdapterAuthSeedMinBytes = (): number => {
  const raw = typeof process !== 'undefined' ? String(process.env['XLN_RADAPTER_AUTH_SEED_MIN_BYTES'] || '').trim() : '';
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 32;
};

const runtimeAdapterCapabilityTtlMs = (): number => {
  const raw = typeof process !== 'undefined' ? String(process.env['XLN_RADAPTER_TOKEN_TTL_MS'] || '').trim() : '';
  if (!raw) return DEFAULT_CAPABILITY_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_CAPABILITY_TTL_MS;
};

const runtimeAdapterCapabilityMaxTtlMs = (): number => {
  const raw = typeof process !== 'undefined' ? String(process.env['XLN_RADAPTER_TOKEN_MAX_TTL_MS'] || '').trim() : '';
  if (!raw) return DEFAULT_CAPABILITY_MAX_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_CAPABILITY_MAX_TTL_MS;
};

const TOKEN_FIELD_PATTERN = /^[A-Za-z0-9._-]+$/;

const normalizeTokenField = (value: string, label: string): string => {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`RADAPTER_AUTH_${label}_REQUIRED`);
  if (Buffer.byteLength(normalized, 'utf8') > 256) throw new Error(`RADAPTER_AUTH_${label}_TOO_LONG`);
  // Delimiter invariant: HMAC preimage fields are separated by `:`. Allowing `:`,
  // whitespace, NUL, or control chars lets two distinct (audience, keyId, tokenId)
  // tuples collide on the same MAC input, bypassing revocation and lane isolation.
  if (!TOKEN_FIELD_PATTERN.test(normalized)) {
    throw new Error(`RADAPTER_AUTH_${label}_INVALID`);
  }
  return normalized;
};

const encodeTokenField = (value: string, label: string): string =>
  Buffer.from(normalizeTokenField(value, label), 'utf8').toString('base64url');

const decodeTokenField = (value: string, label: string): string | null => {
  const raw = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const decoded = Buffer.from(raw, 'base64url');
    if (decoded.toString('base64url') !== raw) return null;
    return normalizeTokenField(decoded.toString('utf8'), label);
  } catch {
    return null;
  }
};

export const resolveRuntimeAdapterAuthAudience = (env: RuntimeReplica | null): string => {
  const explicit = typeof process !== 'undefined' ? String(process.env['XLN_RADAPTER_AUDIENCE'] || '').trim() : '';
  if (explicit) return normalizeTokenField(explicit.toLowerCase(), 'AUDIENCE');
  const runtimeId = String(env?.runtimeId || '').trim().toLowerCase();
  return runtimeId ? normalizeTokenField(runtimeId, 'AUDIENCE') : DEFAULT_CAPABILITY_AUDIENCE;
};

export const runtimeAdapterRevokedTokenIds = (): Set<string> => {
  const raw = typeof process !== 'undefined' ? String(process.env['XLN_RADAPTER_REVOKED_JTIS'] || '').trim() : '';
  if (!raw) return new Set();
  return new Set(raw.split(',').map(value => value.trim()).filter(Boolean));
};

const hmacHex = (seed: string, payload: string): string =>
  bytesToHex(hmacSha256(utf8ToBytes(normalizedSeed(seed)), utf8ToBytes(payload)));

export const deriveRuntimeAdapterCapabilityToken = (
  seed: string,
  role: RuntimeAdapterAuthRole,
  expiresAtMs = Date.now() + runtimeAdapterCapabilityTtlMs(),
  options: RuntimeAdapterCapabilityOptions = {},
): string => {
  const level = normalizeAuthLevel(role);
  const exp = Math.floor(Number(expiresAtMs));
  if (!Number.isFinite(exp) || exp <= Date.now()) {
    throw new Error('RADAPTER_AUTH_EXPIRY_REQUIRED');
  }
  const ttl = exp - Date.now();
  const maxTtlMs = runtimeAdapterCapabilityMaxTtlMs();
  if (ttl > maxTtlMs) {
    throw new Error(`RADAPTER_AUTH_TTL_EXCEEDED: maxTtlMs=${maxTtlMs}`);
  }
  const audience = normalizeTokenField(String(options.audience || resolveRuntimeAdapterAuthAudience(null)).toLowerCase(), 'AUDIENCE');
  const keyId = normalizeTokenField(String(options.keyId || DEFAULT_CAPABILITY_KEY_ID), 'KID');
  const tokenId = normalizeTokenField(String(options.tokenId || bytesToHex(randomBytes(16))), 'JTI');
  const signature = hmacHex(seed, `${AUTH_DOMAIN}:cap:${level}:${exp}:${audience}:${keyId}:${tokenId}`);
  const tokenRole = level === 'inspect' ? 'read' : 'full';
  return [
    CAPABILITY_PREFIX,
    tokenRole,
    String(exp),
    encodeTokenField(audience, 'AUDIENCE'),
    encodeTokenField(keyId, 'KID'),
    encodeTokenField(tokenId, 'JTI'),
    signature,
  ].join('.');
};

const constantTimeEquals = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.byteLength !== rightBuffer.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < leftBuffer.byteLength; index += 1) {
    const leftByte = leftBuffer[index];
    const rightByte = rightBuffer[index];
    if (leftByte === undefined || rightByte === undefined) {
      throw new Error(`RADAPTER_AUTH_COMPARE_INDEX_INVALID:${index}`);
    }
    difference |= leftByte ^ rightByte;
  }
  return difference === 0;
};

export const resolveRuntimeAdapterAuthSeed = (): string | null => {
  const fromEnv = typeof process !== 'undefined' ? String(process.env['XLN_RADAPTER_AUTH_SEED'] || '').trim() : '';
  if (registeredRuntimeAdapterAuthSeed) {
    if (fromEnv && normalizedSeed(fromEnv) !== registeredRuntimeAdapterAuthSeed) {
      throw new Error('RADAPTER_AUTH_SEED_SOURCE_CONFLICT');
    }
    return registeredRuntimeAdapterAuthSeed;
  }
  if (fromEnv) return normalizedSeed(fromEnv);
  return null;
};

export const registerRuntimeAdapterAuthSeed = (seed: string): void => {
  const normalized = normalizedSeed(seed);
  if (registeredRuntimeAdapterAuthSeed && registeredRuntimeAdapterAuthSeed !== normalized) {
    throw new Error('RADAPTER_AUTH_SEED_REGISTRATION_CONFLICT');
  }
  registeredRuntimeAdapterAuthSeed = normalized;
};

export const verifyRuntimeAdapterAuthKey = (
  seed: string | null,
  key: unknown,
  options: RuntimeAdapterAuthVerifyOptions = {},
): RuntimeAdapterAuthLevel | null => {
  return verifyRuntimeAdapterAuthCredential(seed, key, options)?.level ?? null;
};

export const verifyRuntimeAdapterAuthCredential = (
  seed: string | null,
  key: unknown,
  options: RuntimeAdapterAuthVerifyOptions = {},
): RuntimeAdapterAuthVerification | null => {
  if (!seed || typeof key !== 'string' || key.trim().length === 0) return null;
  const candidate = key.trim();
  const parts = candidate.split('.');
  if (parts.length === 7 && parts[0] === CAPABILITY_PREFIX) {
    const role = parts[1] as RuntimeAdapterAuthRole | undefined;
    const expiresAtMs = Math.floor(Number(parts[2]));
    const audience = decodeTokenField(parts[3] || '', 'AUDIENCE');
    const keyId = decodeTokenField(parts[4] || '', 'KID');
    const tokenId = decodeTokenField(parts[5] || '', 'JTI');
    const signature = parts[6] || '';
    if (!role || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return null;
    if (!audience || !keyId || !tokenId) return null;
    const expectedAudience = normalizeTokenField(String(options.audience || resolveRuntimeAdapterAuthAudience(null)).toLowerCase(), 'AUDIENCE');
    if (audience !== expectedAudience) return null;
    if ((expiresAtMs - Date.now()) > (options.maxTtlMs ?? runtimeAdapterCapabilityMaxTtlMs())) return null;
    if (options.revokedTokenIds?.has(tokenId)) return null;
    let level: RuntimeAdapterAuthLevel;
    try {
      level = normalizeAuthLevel(role);
    } catch {
      return null;
    }
    const expected = hmacHex(seed, `${AUTH_DOMAIN}:cap:${level}:${expiresAtMs}:${audience}:${keyId}:${tokenId}`);
    if (constantTimeEquals(signature, expected)) return { level, expiresAtMs, audience, keyId, tokenId };
    return null;
  }
  return null;
};
