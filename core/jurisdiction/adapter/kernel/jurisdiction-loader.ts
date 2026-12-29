/**
 * Centralized jurisdiction loader
 * Single source of truth for loading jurisdictions.json
 * Caches the exact parsed result to avoid multiple file reads.
 * Missing or malformed canonical configuration is fatal: an I/O failure must
 * never masquerade as a deliberately empty network.
 */

// Browser-compatible: Use isBrowser check instead of fs
import { resolveNativeTransportHost } from './native-host';
import { decodeNetworkLogo, type NetworkLogo } from './network-logo';
import { isBrowser } from '../../../support/platform-crypto';
import { siteOrigin } from '../../../support/site-origin';
import { errorMessage } from '../../../support/boundary-guards';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { readJurisdictionsText, resolveJurisdictionsJsonPath } from '../jurisdictions-path';
import { createStructuredLogger } from '../../../support/logger';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireBoolean,
  requireExactBoundaryKeys,
  requireFiniteNumber,
  requireString,
  validateStorageSafeValue,
} from '../../../protocol/boundary-validation';
import {
  decodeJurisdictionGossipAnnouncement,
  type JurisdictionGossipAnnouncement,
} from '../../../protocol/gossip-announcement';

import type { UsdReferenceToken } from '../../../protocol/config/jurisdiction-config';
import {
  isUsdReferenceAsset,
  normalizeUsdReferenceTokens,
  requireCatalogAssetDecimals,
} from '../../machine/config/usd-reference-rate';

const jurisdictionLoaderLog = createStructuredLogger('runtime.jurisdiction_loader');

export type JurisdictionTransport =
  | { mode?: never; tronFullHost?: never; tronSolidityHost?: never }
  | { mode: 'rpc'; tronFullHost?: never; tronSolidityHost?: never }
  | { mode: 'tron'; tronFullHost: string; tronSolidityHost?: string };

type LoadedJurisdictionConfig = {
  name: string;
  chainId: number;
  blockTimeMs: number;
  primary?: boolean;
  entityRegistryDeploymentBlock?: number;
  rpc: string;
  rebalancePolicyUsd?: {
    r2cRequestSoftLimit: number;
    hardLimit: number;
    maxFee: number;
  };
  contracts: {
    entityRegistry: string;
    depository: string;
    account?: string;
    clauseEvaluator?: string;
    hankoVerifier?: string;
  };
  explorer: string;
  currency: string;
  status: string;
  logo?: NetworkLogo;
  /** Registry ids of the assets a deployment record lists for this chain. */
  listedTokenIds?: number[];
  /** The listed contracts this record pins as USD reference assets. */
  usdReferenceTokens?: UsdReferenceToken[];
} & JurisdictionTransport;

export interface JurisdictionsData {
  version: string;
  lastUpdated: string;
  ephemeralTestnet?: boolean;
  storageSchemaVersion?: number;
  jurisdictions: Record<string, LoadedJurisdictionConfig>;
  defaults: {
    timeout: number;
    retryAttempts: number;
    gasLimit: number;
    rebalancePolicyUsd?: {
      r2cRequestSoftLimit: number;
      hardLimit: number;
      maxFee: number;
    };
  };
  officialFoundationSignerId?: string;
  jurisdictionAnnouncements?: JurisdictionGossipAnnouncement[];
}

let cachedJurisdictions: JurisdictionsData | null = null;

const decodePolicy = (
  value: unknown,
  code: string,
): NonNullable<LoadedJurisdictionConfig['rebalancePolicyUsd']> => {
  const policy = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    policy,
    ['r2cRequestSoftLimit', 'hardLimit', 'maxFee'],
    [],
    `${code}_FIELDS`,
  );
  return {
    r2cRequestSoftLimit: requireFiniteNumber(
      policy['r2cRequestSoftLimit'],
      `${code}_SOFT_LIMIT`,
      0,
    ),
    hardLimit: requireFiniteNumber(policy['hardLimit'], `${code}_HARD_LIMIT`, 0),
    maxFee: requireFiniteNumber(policy['maxFee'], `${code}_MAX_FEE`, 0),
  };
};

const requireText = (value: unknown, code: string): string => {
  if (typeof value !== 'string') throw new Error(code);
  return value;
};

const requireNativeHost = (value: unknown, code: string): string => {
  const host = resolveNativeTransportHost(requireString(value, code), isBrowser ? siteOrigin() : undefined);
  if (host !== host.trim() || !URL.canParse(host)) throw new Error(code);
  const url = new URL(host);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || host.includes('#')) {
    throw new Error(code);
  }
  return host;
};

/** Local transport selects real chain I/O; it never adds financial or WAL state. */
export const decodeJurisdictionTransport = (value: Record<string, unknown>, code: string): JurisdictionTransport => {
  const mode = value['mode'];
  if (mode !== undefined && mode !== 'rpc' && mode !== 'tron') throw new Error(`${code}_MODE_INVALID`);
  if (mode !== 'tron') {
    if (value['tronFullHost'] !== undefined || value['tronSolidityHost'] !== undefined) {
      throw new Error(`${code}_TRON_HOST_WITHOUT_TRON_MODE`);
    }
    return mode === 'rpc' ? { mode } : {};
  }
  return {
    mode,
    tronFullHost: requireNativeHost(value['tronFullHost'], `${code}_TRON_FULL_HOST_INVALID`),
    ...(value['tronSolidityHost'] === undefined
      ? {}
      : {
          tronSolidityHost: requireNativeHost(value['tronSolidityHost'], `${code}_TRON_SOLIDITY_HOST_INVALID`),
        }),
  };
};

const decodeListedTokenIds = (value: unknown, code: string): number[] => {
  const ids = Object.entries(requireBoundaryRecord(value, code))
    .map(([symbol, token]) =>
      requireBoundaryInteger(requireBoundaryRecord(token, `${code}_${symbol}`)['tokenId'], `${code}_${symbol}_ID`, 1))
    .sort((left, right) => left - right);
  // The registry numbers assets from 1 without gaps, so a gap or a repeat means a damaged record.
  if (ids.some((id, index) => id !== index + 1)) throw new Error(`${code}_IDS_INVALID`);
  return ids;
};

/**
 * INVARIANT: the key of a `tokens` entry is the record's own statement of which
 * asset the contract is. Only a key that names a protocol reference asset with
 * that asset's decimals becomes a row; the contract's symbol is never asked.
 */
export const decodeUsdReferenceTokens = (value: unknown, code: string): UsdReferenceToken[] =>
  normalizeUsdReferenceTokens(Object.entries(requireBoundaryRecord(value, code)).flatMap(([asset, raw]) => {
    if (!isUsdReferenceAsset(asset)) return [];
    const token = requireBoundaryRecord(raw, `${code}_${asset}`);
    const tokenId = requireBoundaryInteger(token['tokenId'], `${code}_${asset}_ID`, 1);
    const address = requireString(token['address'], `${code}_${asset}_ADDRESS`);
    const decimals = requireBoundaryInteger(token['decimals'], `${code}_${asset}_DECIMALS`);
    if (decimals !== requireCatalogAssetDecimals(asset)) throw new Error(`${code}_${asset}_DECIMALS_MISMATCH:${decimals}`);
    return [{ asset, tokenId, address }];
  }));

/** The `tokens` record a deploying stand writes for the rows it deployed; `decodeUsdReferenceTokens` reads it back. */
export const encodeUsdReferenceTokensRecord = (
  rows: readonly UsdReferenceToken[],
): Record<string, { symbol: string; decimals: number; tokenId: number; address: string }> =>
  Object.fromEntries(normalizeUsdReferenceTokens(rows).map(row => [row.asset, {
    symbol: row.asset,
    decimals: requireCatalogAssetDecimals(row.asset),
    tokenId: row.tokenId,
    address: row.address,
  }]));

/** People write this file, so " Active " means the same as "active" to every reader. */
export const decodeNetworkStatus = (value: unknown, code: string): string =>
  requireString(value, code).trim().toLowerCase();

const decodeJurisdiction = (
  value: unknown,
  code: string,
): LoadedJurisdictionConfig => {
  const entry = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(entry, [
    'name', 'chainId', 'blockTimeMs', 'rpc', 'contracts',
    'explorer', 'currency', 'status',
  ], [
    'description', 'rebalancePolicyUsd',
    'entityRegistryDeploymentBlock', 'tokens', 'tokenRegistry', 'tronContracts', 'evmContracts',
    'primary', 'stackVersion', 'deployer', 'foundationRecipient',
    'mode', 'tronFullHost', 'tronSolidityHost', 'logo',
  ], `${code}_FIELDS`);
  const contracts = requireBoundaryRecord(entry['contracts'], `${code}_CONTRACTS`);
  requireExactBoundaryKeys(
    contracts,
    ['entityRegistry', 'depository'],
    ['account', 'clauseEvaluator', 'hankoVerifier'],
    `${code}_CONTRACT_FIELDS`,
  );
  const decodedContracts: LoadedJurisdictionConfig['contracts'] = {
    entityRegistry: requireString(
      contracts['entityRegistry'],
      `${code}_ENTITY_REGISTRY`,
    ),
    depository: requireString(contracts['depository'], `${code}_DEPOSITORY`),
    ...(contracts['account'] === undefined
      ? {}
      : { account: requireString(contracts['account'], `${code}_ACCOUNT`) }),
    ...(contracts['clauseEvaluator'] === undefined
      ? {}
      : {
          clauseEvaluator: requireString(
            contracts['clauseEvaluator'],
            `${code}_CLAUSE_EVALUATOR`,
          ),
        }),
    ...(contracts['hankoVerifier'] === undefined
      ? {}
      : {
          hankoVerifier: requireString(
            contracts['hankoVerifier'],
            `${code}_HANKO_VERIFIER`,
          ),
        }),
  };
  for (const field of ['tokens', 'tokenRegistry', 'tronContracts', 'evmContracts'] as const) {
    if (entry[field] !== undefined) {
      validateStorageSafeValue(entry[field], `${code}_${field.toUpperCase()}`);
    }
  }
  if (entry['stackVersion'] !== undefined && entry['stackVersion'] !== 'V1') {
    throw new Error(`${code}_STACK_VERSION_INVALID`);
  }
  for (const field of ['deployer', 'foundationRecipient'] as const) {
    if (entry[field] !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(requireString(entry[field], `${code}_${field}`))) {
      throw new Error(`${code}_${field.toUpperCase()}_INVALID`);
    }
  }
  return {
    ...decodeJurisdictionTransport(entry, code),
    name: requireString(entry['name'], `${code}_NAME`),
    chainId: requireBoundaryInteger(entry['chainId'], `${code}_CHAIN_ID`, 1),
    blockTimeMs: requireFiniteNumber(
      entry['blockTimeMs'],
      `${code}_BLOCK_TIME`,
      1,
    ),
    rpc: requireString(entry['rpc'], `${code}_RPC`),
    contracts: decodedContracts,
    explorer: requireText(entry['explorer'], `${code}_EXPLORER`),
    currency: requireString(entry['currency'], `${code}_CURRENCY`),
    status: decodeNetworkStatus(entry['status'], `${code}_STATUS`),
    ...(entry['logo'] === undefined ? {} : { logo: decodeNetworkLogo(entry['logo'], `${code}_LOGO`) }),
    ...(entry['tokens'] === undefined
      ? {}
      : {
          listedTokenIds: decodeListedTokenIds(entry['tokens'], `${code}_TOKENS`),
          usdReferenceTokens: decodeUsdReferenceTokens(entry['tokens'], `${code}_TOKENS`),
        }),
    ...(entry['primary'] === undefined
      ? {}
      : { primary: requireBoolean(entry['primary'], `${code}_PRIMARY`) }),
    ...(entry['entityRegistryDeploymentBlock'] === undefined
      ? {}
      : {
          entityRegistryDeploymentBlock: requireBoundaryInteger(
            entry['entityRegistryDeploymentBlock'],
            `${code}_DEPLOYMENT_BLOCK`,
            1,
          ),
        }),
    ...(entry['rebalancePolicyUsd'] === undefined
      ? {}
      : {
          rebalancePolicyUsd: decodePolicy(
            entry['rebalancePolicyUsd'],
            `${code}_REBALANCE`,
          ),
        }),
  };
};

export const decodeJurisdictionsData = (value: unknown): JurisdictionsData => {
  const root = requireBoundaryRecord(value, 'JURISDICTIONS_ROOT_INVALID');
  requireExactBoundaryKeys(
    root,
    ['version', 'lastUpdated', 'jurisdictions', 'defaults'],
    ['deployVersion', 'networkVersion', 'officialFoundationSignerId', 'jurisdictionAnnouncements', 'ephemeralTestnet', 'storageSchemaVersion'],
    'JURISDICTIONS_ROOT_FIELDS',
  );
  for (const field of ['deployVersion', 'networkVersion'] as const) {
    if (root[field] !== undefined) {
      requireString(root[field], `JURISDICTIONS_${field.toUpperCase()}_INVALID`);
    }
  }
  let officialFoundationSignerId: string | undefined;
  if (root['officialFoundationSignerId'] !== undefined) {
    const decoded = requireString(
      root['officialFoundationSignerId'],
      'JURISDICTIONS_OFFICIAL_FOUNDATION_SIGNER_INVALID',
    );
    if (!/^0x[0-9a-f]{40}$/.test(decoded)) {
      throw new Error('JURISDICTIONS_OFFICIAL_FOUNDATION_SIGNER_INVALID');
    }
    officialFoundationSignerId = decoded;
  }
  const announcementValues = root['jurisdictionAnnouncements'];
  if (announcementValues !== undefined && !Array.isArray(announcementValues)) {
    throw new Error('JURISDICTIONS_GOSSIP_ANNOUNCEMENTS_INVALID');
  }
  const rawEntries = requireBoundaryRecord(
    root['jurisdictions'],
    'JURISDICTIONS_MAP_INVALID',
  );
  const defaults = requireBoundaryRecord(
    root['defaults'],
    'JURISDICTIONS_DEFAULTS_INVALID',
  );
  requireExactBoundaryKeys(
    defaults,
    ['timeout', 'retryAttempts', 'gasLimit'],
    ['rebalancePolicyUsd'],
    'JURISDICTIONS_DEFAULTS_FIELDS',
  );
  return {
    version: requireString(root['version'], 'JURISDICTIONS_VERSION_INVALID'),
    ...(root['storageSchemaVersion'] === undefined ? {} : {
      storageSchemaVersion: requireBoundaryInteger(root['storageSchemaVersion'], 'JURISDICTIONS_STORAGE_SCHEMA_INVALID', 1),
    }),
    ...(root['ephemeralTestnet'] === undefined ? {} : {
      ephemeralTestnet: requireBoolean(root['ephemeralTestnet'], 'JURISDICTIONS_EPHEMERAL_TESTNET_INVALID'),
    }),
    lastUpdated: requireString(
      root['lastUpdated'],
      'JURISDICTIONS_LAST_UPDATED_INVALID',
    ),
    jurisdictions: Object.fromEntries(
      Object.entries(rawEntries).map(([key, entry]) => [
        key,
        decodeJurisdiction(entry, `JURISDICTION_${key}`),
      ]),
    ),
    defaults: {
      timeout: requireBoundaryInteger(
        defaults['timeout'],
        'JURISDICTIONS_DEFAULT_TIMEOUT',
      ),
      retryAttempts: requireBoundaryInteger(
        defaults['retryAttempts'],
        'JURISDICTIONS_DEFAULT_RETRIES',
      ),
      gasLimit: requireBoundaryInteger(
        defaults['gasLimit'],
        'JURISDICTIONS_DEFAULT_GAS_LIMIT',
      ),
      ...(defaults['rebalancePolicyUsd'] === undefined
        ? {}
        : {
            rebalancePolicyUsd: decodePolicy(
              defaults['rebalancePolicyUsd'],
              'JURISDICTIONS_DEFAULT_REBALANCE',
            ),
      }),
    },
    ...(officialFoundationSignerId === undefined ? {} : { officialFoundationSignerId }),
    ...(announcementValues === undefined ? {} : {
      jurisdictionAnnouncements: announcementValues.map((announcement) =>
        decodeJurisdictionGossipAnnouncement(announcement, officialFoundationSignerId),
      ),
    }),
  };
};

export const validateJurisdictionsDataValue = (value: unknown): Record<string, unknown> => {
  decodeJurisdictionsData(value);
  return requireBoundaryRecord(value, 'JURISDICTIONS_ROOT_INVALID');
};

const readNodeEnvFlag = (name: string): boolean =>
  typeof process !== 'undefined' && process.env?.[name] === '1';

const shouldLogJurisdictionLoaderDebug = (): boolean =>
  readNodeEnvFlag('XLN_JURISDICTIONS_DEBUG');

const logJurisdictionLoaderDebug = (message: string, fields: Record<string, unknown> = {}): void => {
  if (shouldLogJurisdictionLoaderDebug()) jurisdictionLoaderLog.info(message, fields);
};

/**
 * Load jurisdictions.json once and cache the result
 * All parts of the system should use this function
 */
export function loadJurisdictions(): JurisdictionsData {
  // Browser compatibility check
  if (isBrowser) {
    throw new Error('loadJurisdictions() not available in browser - use loadJurisdictionsAsync() instead');
  }

  // Return cached result if available (Node.js only)
  if (cachedJurisdictions) {
    return cachedJurisdictions;
  }

  let filePath = '';
  try {
    const fs = require('fs'); // Dynamic require for Node.js only
    const candidates = [resolveJurisdictionsJsonPath()];
    filePath = candidates.find((candidate: string) => fs.existsSync(candidate)) ?? '';

    if (!fs.existsSync(filePath)) {
      throw new Error(
        `JURISDICTIONS_CONFIG_MISSING:path=${resolveJurisdictionsJsonPath()}`,
      );
    }

    const jurisdictionsContent = readJurisdictionsText(filePath);
    cachedJurisdictions = decodeJurisdictionsData(
      JSON.parse(jurisdictionsContent),
    );

    logJurisdictionLoaderDebug('config_loaded', {
      path: filePath,
      version: cachedJurisdictions?.version,
      lastUpdated: cachedJurisdictions?.lastUpdated,
      keys: Object.keys(cachedJurisdictions?.jurisdictions || {}),
    });

    return cachedJurisdictions;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`JURISDICTIONS_LOAD_FAILED:path=${filePath || 'unknown'}:${message}`);
  }
}

/** An operator API that does not answer, or not to the end, is an outage: a wallet must still open without it. */
const fetchBrowserJurisdictions = async (signal: AbortSignal): Promise<string> => {
  let response: Response;
  let body: string;
  try {
    response = await fetch(`${siteOrigin()}/api/jurisdictions?ts=${Date.now()}`, {
      signal,
      cache: 'no-store',
      headers: { 'cache-control': 'no-cache' },
    });
    body = await response.text();
  } catch (error: unknown) {
    throw new RpcTransportUnavailableError(
      `JURISDICTIONS_BROWSER_FETCH_FAILED:${signal.aborted ? 'timeout' : errorMessage(error)}`,
      { cause: error },
    );
  }
  if (!response.ok) throw new RpcTransportUnavailableError(`JURISDICTIONS_BROWSER_HTTP_STATUS:${response.status}`);
  return body;
};

const BROWSER_JURISDICTIONS_CACHE_MS = 15_000;
let browserJurisdictionsCache: { at: number; data: JurisdictionsData } | null = null;
let browserJurisdictionsInFlight: Promise<JurisdictionsData> | null = null;
let browserJurisdictionsEpoch = 0;

/** Reuse an already-validated `/api/jurisdictions` payload fetched during Gate discovery. */
export const seedBrowserJurisdictionsCache = (rawPayload: unknown, fetchedAt = Date.now()): void => {
  if (!isBrowser) return;
  const data = decodeJurisdictionsData(rawPayload);
  const now = Date.now();
  if (!Number.isFinite(fetchedAt) || fetchedAt > now || now - fetchedAt >= BROWSER_JURISDICTIONS_CACHE_MS) return;
  if (browserJurisdictionsCache && browserJurisdictionsCache.at >= fetchedAt) return;
  browserJurisdictionsEpoch += 1;
  browserJurisdictionsInFlight = null;
  browserJurisdictionsCache = { at: fetchedAt, data };
};

/** Both environments decode the same canonical source; browser I/O never reads Node files. */
export const loadJurisdictionsAsync = async (): Promise<JurisdictionsData> => {
  if (!isBrowser) return loadJurisdictions();
  if (browserJurisdictionsCache) {
    const age = Date.now() - browserJurisdictionsCache.at;
    if (age >= 0 && age < BROWSER_JURISDICTIONS_CACHE_MS) {
      return browserJurisdictionsCache.data;
    }
  }
  if (browserJurisdictionsInFlight) return browserJurisdictionsInFlight;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  const epoch = browserJurisdictionsEpoch;
  let request: Promise<JurisdictionsData> | null = null;
  request = (async (): Promise<JurisdictionsData> => {
    try {
      const body = await fetchBrowserJurisdictions(controller.signal);
      try {
        const data = decodeJurisdictionsData(JSON.parse(body));
        if (epoch === browserJurisdictionsEpoch) {
          browserJurisdictionsCache = { at: Date.now(), data };
        }
        return data;
      } catch (error: unknown) {
        jurisdictionLoaderLog.error('browser_config_invalid', { error: errorMessage(error) });
        throw new Error(`JURISDICTIONS_BROWSER_CONFIG_INVALID:${errorMessage(error)}`);
      }
    } finally {
      clearTimeout(timeoutId);
      if (request && browserJurisdictionsInFlight === request) browserJurisdictionsInFlight = null;
    }
  })();
  browserJurisdictionsInFlight = request;
  return request;
};

const hasFreshBrowserJurisdictionsCache = (): boolean => {
  if (!isBrowser || !browserJurisdictionsCache) return false;
  const age = Date.now() - browserJurisdictionsCache.at;
  return age >= 0 && age < BROWSER_JURISDICTIONS_CACHE_MS;
};

/** Resolve only the configured chain/contract identity, never a display name or RPC alias. */
export const resolveJurisdictionTransport = async (
  chainId: number,
  depository: string,
): Promise<JurisdictionTransport | undefined> => {
  const normalizedDepository = depository.toLowerCase();
  const findMatches = (data: JurisdictionsData) =>
    Object.values(data.jurisdictions).filter(jurisdiction =>
      jurisdiction.chainId === chainId && jurisdiction.contracts.depository.toLowerCase() === normalizedDepository);
  const wasCached = hasFreshBrowserJurisdictionsCache();
  let matches = findMatches(await loadJurisdictionsAsync());
  if (wasCached && matches.length === 0) {
    clearJurisdictionsCache();
    matches = findMatches(await loadJurisdictionsAsync());
  }
  if (matches.length > 1) {
    throw new Error(`JURISDICTION_TRANSPORT_BINDING_AMBIGUOUS:${chainId}:${normalizedDepository}`);
  }
  const jurisdiction = matches[0];
  return jurisdiction === undefined ? undefined : decodeJurisdictionTransport(jurisdiction, 'JURISDICTION_TRANSPORT');
};

/**
 * Signed USD reference rows of one stack, by its chain and Depository. A stack
 * this node has no record for has no rows: every token on it is unanchored.
 */
export const resolveJurisdictionUsdReferenceTokens = async (
  chainId: number,
  depository: string,
): Promise<UsdReferenceToken[]> => {
  const normalizedDepository = depository.toLowerCase();
  const findMatches = (data: JurisdictionsData) =>
    Object.values(data.jurisdictions).filter(jurisdiction =>
      jurisdiction.chainId === chainId && jurisdiction.contracts.depository.toLowerCase() === normalizedDepository);
  const wasCached = hasFreshBrowserJurisdictionsCache();
  let matches = findMatches(await loadJurisdictionsAsync());
  if (wasCached && matches.length === 0) {
    clearJurisdictionsCache();
    matches = findMatches(await loadJurisdictionsAsync());
  }
  if (matches.length > 1) {
    throw new Error(`JURISDICTION_REFERENCE_TOKENS_BINDING_AMBIGUOUS:${chainId}:${normalizedDepository}`);
  }
  return matches[0]?.usdReferenceTokens ?? [];
};

export const getConfiguredOfficialFoundationSignerId = (): string | undefined => {
  const configured = typeof process === 'undefined'
    ? undefined
    : process.env?.['XLN_OFFICIAL_FOUNDATION_SIGNER_ID'];
  if (configured !== undefined) {
    const normalized = configured.trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(normalized)) {
      throw new Error('JURISDICTIONS_OFFICIAL_FOUNDATION_SIGNER_INVALID');
    }
    return normalized;
  }
  if (isBrowser) return undefined;
  const fs = require('fs') as { existsSync(path: string): boolean };
  if (!fs.existsSync(resolveJurisdictionsJsonPath())) return undefined;
  return loadJurisdictions().officialFoundationSignerId;
};

export const parseJurisdictionDepositoriesFromJson = (
  raw: string,
  label: string,
): Readonly<Record<number, string>> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label}:json`, { cause: error });
  }
  const root = requireBoundaryRecord(parsed, `${label}:root`);
  const rawJurisdictions = requireBoundaryRecord(root['jurisdictions'], `${label}:jurisdictions`);
  const map: Record<number, string> = {};
  for (const [key, rawEntry] of Object.entries(rawJurisdictions)) {
    const entry = requireBoundaryRecord(rawEntry, `${label}:${key}`);
    const chainId = requireBoundaryInteger(entry['chainId'], `${label}:${key}:chainId`, 1);
    const contracts = requireBoundaryRecord(entry['contracts'], `${label}:${key}:contracts`);
    const depository = String(contracts['depository'] || '').trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(depository)) {
      throw new Error(`${label}:${key}:depository`);
    }
    map[chainId] = depository;
  }
  return map;
};

/**
 * Clear the cache (useful for testing or when file is updated)
 */
export function clearJurisdictionsCache(): void {
  cachedJurisdictions = null;
  browserJurisdictionsCache = null;
  browserJurisdictionsInFlight = null;
  browserJurisdictionsEpoch += 1;
  logJurisdictionLoaderDebug('cache_cleared');
}
