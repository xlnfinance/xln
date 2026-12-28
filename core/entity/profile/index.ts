/**
 * Gossip Layer Implementation for XLN
 *
 * This module implements the gossip layer inside the runtime object.
 * It manages entity profiles in a distributed network.
 */
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';
import { isRecord } from '../../support/boundary-guards';

import { compareCanonicalText } from '../../books/swap/swap-keys';
import { MEMO_GENERATION_BYTES, RecencyMemo } from '../../support/collections/recency-memo';
import { omitUndefined } from '../../support/omit-undefined';
import { observePerfCount, timePerfPhase } from '../../support/performance/profile';
import { LIMITS, UINT16_MAX } from '../../config/constants';
import {
  canonicalConsensusValuesEqual,
  encodeCanonicalConsensusBytes,
} from '../../protocol/serialization/binary-codec';
import { MAX_ROUTING_FEE_PPM } from '../../pathfinding/fees';
import type { AccountStateDomain } from '../../types/account';
import { normalizeAccountStateDomain } from '../../account/commitment/state-root';
import { HANKO_MAX_BYTES } from '../../hanko/codec';
import {
  toEntityId,
  toRuntimeId,
  type EntityId,
  type RuntimeId,
} from '../../protocol/identity';
import { toUnixMs, type UnixMs } from '../../protocol/units';

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

const assertCanonicalStringList = (values: string[], maxCount: number, maxBytes: number, code: string): void => {
  if (values.length > maxCount) throw new Error(`${code}_COUNT`);
  let previous = '';
  for (const value of values) {
    if (utf8Bytes(value) > maxBytes || (previous && compareCanonicalText(previous, value) >= 0)) throw new Error(code);
    previous = value;
  }
};

/** Canonical display name used by both Entity consensus and network profiles. */
export const normalizeEntityName = (raw: unknown, entityId: string): string => {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return `Entity ${entityId.slice(-4)}`;
};

export const PROFILE_ENTITY_KINDS = [
  'company',
  'foundation',
  'government',
  'nonprofit',
  'person',
  'protocol',
] as const;

export const PROFILE_ENTITY_SECTORS = [
  'commerce',
  'education',
  'energy',
  'finance',
  'healthcare',
  'infrastructure',
  'media',
  'professional-services',
  'public-sector',
  'real-estate',
  'technology',
] as const;

export type ProfileEntityKind = typeof PROFILE_ENTITY_KINDS[number];
export type ProfileEntitySector = typeof PROFILE_ENTITY_SECTORS[number];

export const isProfileEntityKind = (value: unknown): value is ProfileEntityKind =>
  typeof value === 'string' && PROFILE_ENTITY_KINDS.includes(value as ProfileEntityKind);

export const isProfileEntitySector = (value: unknown): value is ProfileEntitySector =>
  typeof value === 'string' && PROFILE_ENTITY_SECTORS.includes(value as ProfileEntitySector);

type ProfileMetadata = {
  isHub: boolean;
  entityKind?: ProfileEntityKind;
  sectors?: ProfileEntitySector[];
  hubName?: string;
  routingFeePPM: number;
  baseFee: bigint;
  swapTakerFeeBps?: number;
  jurisdiction?: ProfileJurisdiction;
  mirrors?: ProfileMirror[];
  profileHanko?: string;
  policyVersion?: number;
  rebalanceBaseFee?: string;
  rebalanceLiquidityFeeBps?: string;
  rebalanceGasFee?: string;
  rebalanceTimeoutMs?: number;
};

export type ProfileJurisdiction = {
  name: string;
  chainId?: number;
  entityRegistryAddress?: string;
  depositoryAddress?: string;
};

export type ProfileMirror = {
  entityId: string;
  jurisdiction: ProfileJurisdiction;
};

export type ProfileTokenCapacity = {
  inCapacity: bigint;
  outCapacity: bigint;
};

export type ProfileAccount = {
  counterpartyId: string;
  domain: AccountStateDomain;
  tokenCapacities:
    | Map<number | string, ProfileTokenCapacity>
    | Record<string, ProfileTokenCapacity>;
};

const parseRoutingFeePPM = (raw: unknown, entityId: string): number => {
  const value = raw === undefined ? 1 : Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > MAX_ROUTING_FEE_PPM) {
    throw new Error(`GOSSIP_PROFILE_ROUTING_FEE_PPM_INVALID: entity=${entityId}`);
  }
  return value;
};

export type Profile = {
  entityId: string;
  entityEncryptionPublicKey: string;
  name: string;
  avatar: string;
  bio: string;
  website: string;
  lastUpdated: number;
  runtimeId: string; // Runtime identity (usually signer1 address)
  runtimeEncPubKey: string;
  runtimeSignature?: string;
  publicAccounts: string[]; // direct peers with inbound capacity
  wsUrl: string | null; // public direct websocket endpoint for this runtime
  relays: string[]; // preferred relay runtimes
  metadata: ProfileMetadata;
  accounts: ProfileAccount[];
};

type DecodedProfileAccount = ProfileAccount & Readonly<{
  counterpartyId: EntityId;
}>;

export type DecodedProfile = Profile & Readonly<{
  entityId: EntityId;
  runtimeId: RuntimeId;
  lastUpdated: UnixMs;
  publicAccounts: EntityId[];
  accounts: DecodedProfileAccount[];
}>;

export const isHubProfile = (profile: Profile): boolean =>
  profile.metadata.isHub === true;

const text = (raw: unknown): string => typeof raw === 'string' ? raw : '';
const trimmedText = (raw: unknown): string => text(raw).trim();

const normalizeX25519Key = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const prefixed = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
  return /^0x[0-9a-fA-F]{64}$/.test(prefixed) ? prefixed.toLowerCase() : null;
};

const assertProfileByteLimit = (value: unknown, entityId: string): void => {
  const bytes = encodeCanonicalConsensusBytes(value).byteLength;
  if (bytes > LIMITS.MAX_PROFILE_BYTES) {
    throw new Error(`GOSSIP_PROFILE_BYTE_LIMIT_EXCEEDED:entity=${entityId || 'unknown'}:bytes=${bytes}:max=${LIMITS.MAX_PROFILE_BYTES}`);
  }
};

const assertOnlyAllowedKeys = (
  raw: object,
  allowedKeys: readonly string[],
  errorPrefix: string,
  entityId: string,
): void => {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`${errorPrefix}: entity=${entityId} key=${key}`);
    }
  }
};

const ALLOWED_PROFILE_KEYS = [
  'entityId',
  'entityEncryptionPublicKey',
  'name',
  'avatar',
  'bio',
  'website',
  'lastUpdated',
  'runtimeId',
  'runtimeEncPubKey',
  'runtimeSignature',
  'publicAccounts',
  'wsUrl',
  'relays',
  'metadata',
  'accounts',
] as const;

const ALLOWED_PROFILE_METADATA_KEYS = [
  'isHub',
  'entityKind',
  'sectors',
  'hubName',
  'routingFeePPM',
  'baseFee',
  'swapTakerFeeBps',
  'jurisdiction',
  'mirrors',
  'profileHanko',
  'policyVersion',
  'rebalanceBaseFee',
  'rebalanceLiquidityFeeBps',
  'rebalanceGasFee',
  'rebalanceTimeoutMs',
] as const;

const ALLOWED_PROFILE_ACCOUNT_KEYS = [
  'counterpartyId',
  'domain',
  'tokenCapacities',
] as const;

const ALLOWED_PROFILE_TOKEN_CAPACITY_KEYS = [
  'inCapacity',
  'outCapacity',
] as const;

const ALLOWED_PROFILE_JURISDICTION_KEYS = [
  'name',
  'chainId',
  'entityRegistryAddress',
  'depositoryAddress',
] as const;

const ALLOWED_PROFILE_MIRROR_KEYS = [
  'entityId',
  'jurisdiction',
] as const;

const normalizeStringArray = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim();
    if (!normalized) continue;
    result.push(normalized);
  }
  return result;
};

const parseProfileEntityKind = (raw: unknown, entityId: string): ProfileEntityKind | undefined => {
  if (raw === undefined) return undefined;
  if (!isProfileEntityKind(raw)) {
    throw new Error(`GOSSIP_PROFILE_ENTITY_KIND_INVALID: entity=${entityId}`);
  }
  return raw as ProfileEntityKind;
};

const parseProfileEntitySectors = (raw: unknown, entityId: string): ProfileEntitySector[] | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) {
    throw new Error(`GOSSIP_PROFILE_ENTITY_SECTORS_INVALID: entity=${entityId}`);
  }
  const sectors = raw.map(value => {
    if (!isProfileEntitySector(value)) {
      throw new Error(`GOSSIP_PROFILE_ENTITY_SECTOR_INVALID: entity=${entityId}`);
    }
    return value as ProfileEntitySector;
  });
  assertCanonicalStringList(sectors, 4, 32, `GOSSIP_PROFILE_ENTITY_SECTORS_NONCANONICAL: entity=${entityId}`);
  return sectors;
};

const normalizeWsUrl = (raw: unknown): string | null => {
  if (raw == null) return null;
  if (typeof raw !== 'string') {
    throw new Error('GOSSIP_PROFILE_WS_URL_INVALID');
  }
  const normalized = raw.trim();
  if (!normalized) return null;
  if (!normalized.startsWith('ws://') && !normalized.startsWith('wss://')) {
    throw new Error('GOSSIP_PROFILE_WS_URL_INVALID');
  }
  return normalized;
};

const parsePositiveTimestamp = (raw: unknown, entityId: string): number => {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`GOSSIP_PROFILE_LAST_UPDATED_REQUIRED: entity=${entityId}`);
  }
  return Math.floor(value);
};

const parseUint16 = (raw: unknown, field: string, entityId: string): number => {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < 0 ||
    raw > UINT16_MAX
  ) {
    throw new Error(`${field}: entity=${entityId}`);
  }
  return raw;
};

const parseBigIntValue = (raw: unknown, field: string, entityId: string): bigint => {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number' && Number.isInteger(raw)) return BigInt(raw);
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return BigInt(raw);
  if (isRecord(raw) && raw['__xlnType'] === 'BigInt' && typeof raw['value'] === 'string' && /^-?\d+$/.test(raw['value'])) {
    return BigInt(raw['value']);
  }
  throw rejectFailure(field, `${field}: entity=${entityId}`);
};

const parseUint256Text = (raw: unknown, field: string, entityId: string): string | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(raw)) throw rejectFailure(field, `${field}: entity=${entityId}`);
  const value = BigInt(raw);
  if (value >= (1n << 256n)) throw rejectFailure(field, `${field}: entity=${entityId}`);
  return value.toString();
};

const parseProfileJurisdiction = (raw: unknown, entityId: string, field: string): ProfileJurisdiction | undefined => {
  if (raw == null) return undefined;
  if (!isRecord(raw)) {
    throw new Error(`${field}_INVALID: entity=${entityId}`);
  }
  assertOnlyAllowedKeys(raw, ALLOWED_PROFILE_JURISDICTION_KEYS, `${field}_UNKNOWN_FIELD`, entityId);
  const name = trimmedText(raw['name']);
  if (!name || utf8Bytes(name) > 128) {
    throw new Error(`${field}_NAME_REQUIRED: entity=${entityId}`);
  }
  const chainIdRaw = raw['chainId'];
  const chainId = chainIdRaw === undefined ? undefined : Number(chainIdRaw);
  if (chainIdRaw !== undefined && (typeof chainId !== 'number' || !Number.isFinite(chainId) || chainId <= 0)) {
    throw new Error(`${field}_CHAIN_ID_INVALID: entity=${entityId}`);
  }
  const entityRegistryAddress = trimmedText(raw['entityRegistryAddress']);
  const depositoryAddress = trimmedText(raw['depositoryAddress']);
  for (const [label, address] of [['entityRegistryAddress', entityRegistryAddress], ['depositoryAddress', depositoryAddress]] as const) {
    if (address && !/^0x[0-9a-f]{40}$/.test(address)) {
      throw new Error(`${field}_${label}_INVALID: entity=${entityId}`);
    }
  }
  return omitUndefined({
    name,
    chainId: chainId === undefined ? undefined : Math.floor(chainId),
    entityRegistryAddress: entityRegistryAddress || undefined,
    depositoryAddress: depositoryAddress || undefined,
  });
};

const parseProfileMirrors = (raw: unknown, entityId: string): ProfileMirror[] | undefined => {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`GOSSIP_PROFILE_MIRRORS_INVALID: entity=${entityId}`);
  }
  if (raw.length > 16) throw new Error(`GOSSIP_PROFILE_MIRRORS_COUNT_INVALID: entity=${entityId}`);
  const mirrors: ProfileMirror[] = [];
  const seen = new Set<string>();
  let previousKey = '';
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new Error(`GOSSIP_PROFILE_MIRROR_INVALID: entity=${entityId}`);
    }
    assertOnlyAllowedKeys(item, ALLOWED_PROFILE_MIRROR_KEYS, 'GOSSIP_PROFILE_MIRROR_UNKNOWN_FIELD', entityId);
    const mirrorEntityId = trimmedText(item['entityId']);
    if (!/^0x[0-9a-f]{64}$/.test(mirrorEntityId)) {
      throw new Error(`GOSSIP_PROFILE_MIRROR_ENTITY_REQUIRED: entity=${entityId}`);
    }
    if (seen.has(mirrorEntityId)) throw new Error(`GOSSIP_PROFILE_MIRROR_DUPLICATE: entity=${entityId}`);
    seen.add(mirrorEntityId);
    const jurisdiction = parseProfileJurisdiction(item['jurisdiction'], entityId, 'GOSSIP_PROFILE_MIRROR_JURISDICTION');
    if (!jurisdiction) {
      throw new Error(`GOSSIP_PROFILE_MIRROR_JURISDICTION_REQUIRED: entity=${entityId}`);
    }
    const key = `${mirrorEntityId}\u0000${jurisdiction.name}`;
    if (previousKey && compareCanonicalText(previousKey, key) >= 0) {
      throw new Error(`GOSSIP_PROFILE_MIRRORS_NONCANONICAL: entity=${entityId}`);
    }
    previousKey = key;
    mirrors.push({ entityId: mirrorEntityId, jurisdiction });
  }
  return mirrors;
};

const parseProfileTokenCapacities = (
  raw: unknown,
  entityId: string,
  counterpartyId: string,
): Record<string, ProfileTokenCapacity> => {
  const record = isRecord(raw)
    ? raw
    : raw instanceof Map
      ? Object.fromEntries(raw.entries())
      : null;
  if (!record) {
    throw new Error(
      `GOSSIP_PROFILE_ACCOUNT_TOKEN_CAPACITIES_INVALID: entity=${entityId} counterparty=${counterpartyId}`,
    );
  }
  const capacities: Record<string, ProfileTokenCapacity> = {};
  let previousTokenId = '';
  for (const [tokenId, capacityRaw] of Object.entries(record)) {
    if (!/^(0|[1-9][0-9]*)$/.test(tokenId) || BigInt(tokenId) > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`GOSSIP_PROFILE_ACCOUNT_TOKEN_ID_INVALID: entity=${entityId} counterparty=${counterpartyId} token=${tokenId}`);
    }
    if (previousTokenId && BigInt(previousTokenId) >= BigInt(tokenId)) {
      throw new Error(`GOSSIP_PROFILE_ACCOUNT_TOKENS_NONCANONICAL: entity=${entityId} counterparty=${counterpartyId}`);
    }
    previousTokenId = tokenId;
    if (!isRecord(capacityRaw)) {
      throw new Error(
        `GOSSIP_PROFILE_ACCOUNT_TOKEN_CAPACITY_INVALID: entity=${entityId} counterparty=${counterpartyId} token=${tokenId}`,
      );
    }
    assertOnlyAllowedKeys(
      capacityRaw,
      ALLOWED_PROFILE_TOKEN_CAPACITY_KEYS,
      'GOSSIP_PROFILE_ACCOUNT_TOKEN_CAPACITY_UNKNOWN_FIELD',
      entityId,
    );
    const inCapacity = parseBigIntValue(
      capacityRaw['inCapacity'],
      'GOSSIP_PROFILE_ACCOUNT_IN_CAPACITY_INVALID',
      entityId,
    );
    const outCapacity = parseBigIntValue(
      capacityRaw['outCapacity'],
      'GOSSIP_PROFILE_ACCOUNT_OUT_CAPACITY_INVALID',
      entityId,
    );
    if (inCapacity < 0n || outCapacity < 0n) {
      throw new Error(
        `GOSSIP_PROFILE_ACCOUNT_CAPACITY_NEGATIVE: entity=${entityId} counterparty=${counterpartyId} token=${tokenId}`,
      );
    }
    capacities[tokenId] = { inCapacity, outCapacity };
  }
  return capacities;
};

const parseProfileAccounts = (raw: unknown, entityId: string): DecodedProfileAccount[] => {
  if (!Array.isArray(raw)) throw rejectFailure('GOSSIP_PROFILE_ACCOUNTS_INVALID', `GOSSIP_PROFILE_ACCOUNTS_INVALID: entity=${entityId}`);
  if (raw.length > 1000) throw new Error(`GOSSIP_PROFILE_ACCOUNTS_COUNT_INVALID: entity=${entityId}`);
  let previousCounterparty = '';
  return raw.map((accountRaw) => {
    if (!isRecord(accountRaw)) {
      throw new Error(`GOSSIP_PROFILE_ACCOUNT_INVALID: entity=${entityId}`);
    }
    assertOnlyAllowedKeys(accountRaw, ALLOWED_PROFILE_ACCOUNT_KEYS, 'GOSSIP_PROFILE_ACCOUNT_UNKNOWN_FIELD', entityId);
    const rawCounterpartyId = trimmedText(accountRaw['counterpartyId']);
    if (!/^0x[0-9a-f]{64}$/.test(rawCounterpartyId) || rawCounterpartyId <= previousCounterparty) {
      throw new Error(`GOSSIP_PROFILE_ACCOUNT_COUNTERPARTY_REQUIRED: entity=${entityId}`);
    }
    const counterpartyId = toEntityId(rawCounterpartyId);
    previousCounterparty = counterpartyId;
    const tokenCapacities = parseProfileTokenCapacities(accountRaw['tokenCapacities'], entityId, counterpartyId);
    if (Object.keys(tokenCapacities).length > 16) {
      throw new Error(`GOSSIP_PROFILE_ACCOUNT_TOKEN_COUNT_INVALID: entity=${entityId} counterparty=${counterpartyId}`);
    }
    return {
      counterpartyId,
      domain: normalizeAccountStateDomain(
        accountRaw['domain'],
        `GOSSIP_PROFILE_ACCOUNT_DOMAIN:${entityId}:${counterpartyId}`,
      ),
      tokenCapacities,
    };
  });
};

const parseProfileMetadata = (
  metadataRaw: Record<string, unknown>,
  entityId: string,
): ProfileMetadata => {
  const profileHanko = metadataRaw['profileHanko'];
  if (typeof profileHanko === 'string' && (!/^0x(?:[0-9a-f]{2})*$/.test(profileHanko) || (profileHanko.length - 2) / 2 > HANKO_MAX_BYTES)) {
    throw new Error(`GOSSIP_PROFILE_HANKO_INVALID: entity=${entityId}`);
  }
  const jurisdiction = parseProfileJurisdiction(metadataRaw['jurisdiction'], entityId, 'GOSSIP_PROFILE_JURISDICTION');
  const mirrors = parseProfileMirrors(metadataRaw['mirrors'], entityId);
  const hubName = trimmedText(metadataRaw['hubName']);
  if (utf8Bytes(hubName) > 128) throw new Error(`GOSSIP_PROFILE_HUB_NAME_TOO_LONG: entity=${entityId}`);
  const policyVersion = metadataRaw['policyVersion'];
  if (policyVersion !== undefined && (!Number.isSafeInteger(policyVersion) || Number(policyVersion) < 0)) {
    throw new Error(`GOSSIP_PROFILE_POLICY_VERSION_INVALID: entity=${entityId}`);
  }
  const rebalanceTimeoutMs = metadataRaw['rebalanceTimeoutMs'];
  if (rebalanceTimeoutMs !== undefined && (!Number.isSafeInteger(rebalanceTimeoutMs) || Number(rebalanceTimeoutMs) < 0)) {
    throw new Error(`GOSSIP_PROFILE_REBALANCE_TIMEOUT_INVALID: entity=${entityId}`);
  }
  const uint = (key: string, code: string) => parseUint256Text(metadataRaw[key], code, entityId);
  const rebalanceFees = {
    rebalanceBaseFee: uint('rebalanceBaseFee', 'GOSSIP_PROFILE_REBALANCE_BASE_FEE_INVALID'),
    rebalanceLiquidityFeeBps: uint('rebalanceLiquidityFeeBps', 'GOSSIP_PROFILE_REBALANCE_LIQUIDITY_FEE_INVALID'),
    rebalanceGasFee: uint('rebalanceGasFee', 'GOSSIP_PROFILE_REBALANCE_GAS_FEE_INVALID'),
  };
  const swapTakerFeeBps = metadataRaw['swapTakerFeeBps'];
  return omitUndefined({
    isHub: metadataRaw['isHub'] === true,
    entityKind: parseProfileEntityKind(metadataRaw['entityKind'], entityId),
    sectors: parseProfileEntitySectors(metadataRaw['sectors'], entityId),
    hubName: hubName || undefined,
    routingFeePPM: parseRoutingFeePPM(metadataRaw['routingFeePPM'], entityId),
    baseFee: parseBigIntValue(metadataRaw['baseFee'], 'GOSSIP_PROFILE_BASE_FEE_INVALID', entityId),
    swapTakerFeeBps: swapTakerFeeBps === undefined
      ? undefined
      : parseUint16(swapTakerFeeBps, 'GOSSIP_PROFILE_SWAP_TAKER_FEE_BPS_INVALID', entityId),
    jurisdiction,
    mirrors,
    profileHanko: typeof profileHanko === 'string' ? profileHanko : undefined,
    policyVersion: policyVersion === undefined ? undefined : Number(policyVersion),
    ...rebalanceFees,
    rebalanceTimeoutMs: rebalanceTimeoutMs === undefined ? undefined : Number(rebalanceTimeoutMs),
  });
};

export const parseProfile = (raw: unknown): DecodedProfile => {
  if (!isRecord(raw)) {
    throw new Error('GOSSIP_PROFILE_OBJECT_REQUIRED');
  }
  // Gossip, Entity infra materialization and proposal apply pass the same
  // immutable object through several boundaries. Only the frozen result of a
  // complete strict parse is its own canonical profile, so doing that parse
  // again cannot add authority; it only re-encodes the whole profile for its
  // byte limit and rebuilds every nested collection.
  if (canonicalProfiles.get(raw as Profile) === raw) return raw as DecodedProfile;
  const rawEntityId = trimmedText(raw['entityId']);
  assertProfileByteLimit(raw, rawEntityId);
  if (!/^0x[0-9a-f]{64}$/.test(rawEntityId)) {
    throw new Error('GOSSIP_PROFILE_ENTITY_ID_REQUIRED');
  }
  const entityId = toEntityId(rawEntityId);
  const entityEncryptionPublicKey = normalizeX25519Key(raw['entityEncryptionPublicKey']);
  if (!entityEncryptionPublicKey) {
    throw new Error(`GOSSIP_PROFILE_ENTITY_ENCRYPTION_PUBLIC_KEY_REQUIRED: entity=${entityId}`);
  }
  const metadataRaw = raw['metadata'];
  if (!isRecord(metadataRaw)) {
    throw new Error(`GOSSIP_PROFILE_METADATA_REQUIRED: entity=${entityId}`);
  }
  assertOnlyAllowedKeys(raw, ALLOWED_PROFILE_KEYS, 'GOSSIP_PROFILE_UNKNOWN_FIELD', entityId);
  assertOnlyAllowedKeys(metadataRaw, ALLOWED_PROFILE_METADATA_KEYS, 'GOSSIP_PROFILE_METADATA_UNKNOWN_FIELD', entityId);
  const name = trimmedText(raw['name']);
  if (!name) {
    throw new Error(`GOSSIP_PROFILE_NAME_REQUIRED: entity=${entityId}`);
  }
  const lastUpdated = toUnixMs(parsePositiveTimestamp(raw['lastUpdated'], entityId));
  const runtimeEncPubKey = normalizeX25519Key(raw['runtimeEncPubKey']);
  if (!runtimeEncPubKey) {
    throw new Error(`GOSSIP_PROFILE_RUNTIME_ENC_PUBKEY_REQUIRED: entity=${entityId}`);
  }
  const rawRuntimeId = trimmedText(raw['runtimeId']);
  if (!rawRuntimeId) {
    throw new Error(`GOSSIP_PROFILE_RUNTIME_ID_REQUIRED: entity=${entityId}`);
  }
  const runtimeId = toRuntimeId(rawRuntimeId);
  const rawPublicAccounts = normalizeStringArray(raw['publicAccounts']);
  const wsUrl = normalizeWsUrl(raw['wsUrl']);
  const relays = normalizeStringArray(raw['relays']);
  assertCanonicalStringList(rawPublicAccounts, 1000, 66, `GOSSIP_PROFILE_PUBLIC_ACCOUNTS_NONCANONICAL: entity=${entityId}`);
  assertCanonicalStringList(relays, 8, 2048, `GOSSIP_PROFILE_RELAYS_NONCANONICAL: entity=${entityId}`);
  if (rawPublicAccounts.some(accountId => !/^0x[0-9a-f]{64}$/.test(accountId))) {
    throw new Error(`GOSSIP_PROFILE_PUBLIC_ACCOUNT_ID_INVALID: entity=${entityId}`);
  }
  const publicAccounts = rawPublicAccounts.map(toEntityId);
  if (relays.some(relay => normalizeWsUrl(relay) !== relay)) {
    throw new Error(`GOSSIP_PROFILE_RELAY_URL_INVALID: entity=${entityId}`);
  }
  for (const [value, maxBytes, field] of [
    [name, 128, 'TEXT'],
    [runtimeId, 128, 'TEXT'],
    [text(raw['bio']), 4096, 'BIO'],
    [text(raw['avatar']), 2048, 'AVATAR'],
    [text(raw['website']), 2048, 'WEBSITE'],
    [wsUrl ?? '', 2048, 'WS_URL'],
  ] as const) {
    if (utf8Bytes(value) > maxBytes) {
      throw new Error(`GOSSIP_PROFILE_${field}_TOO_LONG: entity=${entityId}`);
    }
  }
  const metadata = parseProfileMetadata(metadataRaw, entityId);
  const runtimeSignature = trimmedText(raw['runtimeSignature']).toLowerCase();
  const result: DecodedProfile = {
    entityId,
    entityEncryptionPublicKey,
    name,
    avatar: text(raw['avatar']),
    bio: text(raw['bio']),
    website: text(raw['website']),
    lastUpdated,
    runtimeId,
    runtimeEncPubKey,
    ...(runtimeSignature && { runtimeSignature }),
    publicAccounts,
    wsUrl,
    relays,
    metadata,
    accounts: parseProfileAccounts(raw['accounts'], entityId),
  };
  freezeCanonicalProfileValue(result, new Set());
  canonicalProfiles.set(result, result);
  return result;
};

/**
 * The canonical profile of each object that was parsed; a canonical profile is its own. Strangers choose what passes
 * here, so the memo is limited in bytes too, not only in profiles.
 */
const canonicalProfiles = new RecencyMemo<Profile, Profile>(4_096, MEMO_GENERATION_BYTES);

const freezeCanonicalProfileValue = (value: unknown, seen: Set<object>): void => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach(item => freezeCanonicalProfileValue(item, seen));
  } else {
    Object.values(value as Record<string, unknown>)
      .forEach(item => freezeCanonicalProfileValue(item, seen));
  }
  Object.freeze(value);
};

export const canonicalizeProfile = (profile: Profile): Profile =>
  timePerfPhase('profile.canonicalize', () => {
    observePerfCount('profile.canonicalize');
    const cached = canonicalProfiles.get(profile);
    if (cached && (cached === profile || canonicalConsensusValuesEqual(profile, cached))) return cached;
    const entityId = profile.entityId.trim();
    if (profile.entityEncryptionPublicKey !== normalizeX25519Key(profile.entityEncryptionPublicKey)) {
      throw new Error(`GOSSIP_PROFILE_ENTITY_ENCRYPTION_PUBLIC_KEY_NOT_NORMALIZED: entity=${entityId}`);
    }
    const canonical = parseProfile(profile);
    if (profile.runtimeEncPubKey !== canonical.runtimeEncPubKey) {
      throw new Error(`GOSSIP_PROFILE_RUNTIME_ENC_PUBKEY_NOT_NORMALIZED: entity=${entityId}`);
    }
    if (profile.name !== canonical.name) throw new Error(`GOSSIP_PROFILE_NAME_NOT_NORMALIZED: entity=${entityId}`);
    // Gossip retains the canonical result, so steady-state hash and authority checks return it by identity.
    return canonicalProfiles.set(profile, canonical);
  });
