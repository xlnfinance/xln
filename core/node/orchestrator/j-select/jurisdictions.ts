import { STORAGE_SCHEMA_VERSION } from '../../storage/keys';
import { nativeRestProxyHost } from '../../api/server/rpc/tron-proxy';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createJAdapter } from '../../../jurisdiction/adapter';
import type { JAdapter, JTokenInfo } from '../../../jurisdiction/adapter/types';
import { resolveJurisdictionsJsonPath } from '../../../jurisdiction/adapter/jurisdictions-path';
import { computeJurisdictionsNetworkVersion } from '../../../jurisdiction/adapter/kernel/jurisdictions-version';
import { decodeJurisdictionTransport, encodeUsdReferenceTokensRecord } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { devCatalogUsdReferenceTokens } from '../../../jurisdiction/machine/config/usd-reference-rate';
import { DEV_CHAIN_IDS, isTronChainId, VALUELESS_CHAIN_IDS } from '../../../jurisdiction/adapter/chain-ids';
import { isLoopbackUrl, normalizeLoopbackUrl, toPublicRpcUrl } from '../../network/p2p/loopback-url';
import { requireBoundaryRecord, requireBoundaryUint } from '../../../protocol/boundary-validation';
import {
  assertCanonicalRpcContractStack,
  findRpcContractDeploymentBlock,
  findMissingRpcContractCode,
  REQUIRED_RPC_CONTRACT_KEYS,
  type RpcContractAddresses,
} from '../bootstrap/contract-readiness';
import {
  isRpc2Jurisdiction,
  selectPrimaryHubJurisdiction,
  type HubJurisdictionEntry,
  type PrimaryHubJurisdiction,
} from './jurisdiction-select';

type AttachExistingJurisdictions = Readonly<{
  primaryKey: string;
  nativeKey: string;
  /** Preflight binds both checks and the reported digest to these exact bytes. */
  recordText?: string;
}>;

export type OrchestratorJurisdictionsConfig = {
  shardJurisdictionsPath: string;
  rpc2Url: string;
  rpcUrls?: Record<number, string>;
  ephemeralTestnet?: boolean;
  /** Exact keys of an operator-supplied pair. Its record and chains are read-only. */
  attachExisting?: AttachExistingJurisdictions;
};

export type ShardJurisdictionsFile = Record<string, unknown> & {
  version?: unknown;
  jurisdictions?: Record<string, HubJurisdictionEntry>;
  defaults?: Record<string, unknown>;
};

const decodeHubJurisdictionEntry = (value: unknown, code: string): HubJurisdictionEntry => {
  const entry = requireBoundaryRecord(value, code);
  const name = entry['name'];
  const chainId = entry['chainId'];
  const deploymentBlock = entry['entityRegistryDeploymentBlock'];
  const rpc = entry['rpc'];
  const contractsRaw = entry['contracts'];
  if ((name !== undefined && typeof name !== 'string') ||
      (chainId !== undefined && (!Number.isSafeInteger(chainId) || Number(chainId) <= 0)) ||
      (deploymentBlock !== undefined && (!Number.isSafeInteger(deploymentBlock) || Number(deploymentBlock) < 1)) ||
      (rpc !== undefined && typeof rpc !== 'string')) {
    throw new Error(`${code}_FIELDS_INVALID`);
  }
  let contracts: Record<string, unknown> | undefined;
  if (contractsRaw !== undefined) {
    const rawContracts = requireBoundaryRecord(contractsRaw, `${code}_CONTRACTS_INVALID`);
    for (const [key, address] of Object.entries(rawContracts)) {
      if (typeof address !== 'string') throw new Error(`${code}_CONTRACT_${key}_INVALID`);
    }
    contracts = { ...rawContracts };
  }
  return {
    ...entry,
    ...decodeJurisdictionTransport(entry, code),
    ...(name === undefined ? {} : { name }),
    ...(chainId === undefined ? {} : { chainId: Number(chainId) }),
    ...(deploymentBlock === undefined ? {} : { entityRegistryDeploymentBlock: Number(deploymentBlock) }),
    ...(rpc === undefined ? {} : { rpc }),
    ...(contracts === undefined ? {} : { contracts }),
  };
};

export const parseShardJurisdictions = (raw: string, label: string): ShardJurisdictionsFile => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label}:json`, { cause: error });
  }
  const root = requireBoundaryRecord(parsed, `${label}:root`);
  const version = root['version'];
  const defaults = root['defaults'];
  if (version !== undefined && typeof version !== 'string') throw new Error(`${label}:version`);
  if (defaults !== undefined) requireBoundaryRecord(defaults, `${label}:defaults`);
  const rawJurisdictions = root['jurisdictions'];
  let jurisdictions: Record<string, HubJurisdictionEntry> | undefined;
  if (rawJurisdictions !== undefined) {
    const entries = requireBoundaryRecord(rawJurisdictions, `${label}:jurisdictions`);
    jurisdictions = Object.fromEntries(Object.entries(entries).map(([key, entry]) => {
      if (!key.trim()) throw new Error(`${label}:jurisdiction_key`);
      return [key, decodeHubJurisdictionEntry(entry, `${label}:jurisdiction=${key}`)];
    }));
  }
  return {
    ...root,
    ...(version === undefined ? {} : { version }),
    ...(defaults === undefined ? {} : { defaults: requireBoundaryRecord(defaults, `${label}:defaults`) }),
    ...(jurisdictions === undefined ? {} : { jurisdictions }),
  };
};

type CompleteRpcContractAddresses = Record<(typeof REQUIRED_RPC_CONTRACT_KEYS)[number], string>;

type PersistedJTokenInfo = Omit<JTokenInfo, 'externalTokenId'> & {
  externalTokenId: string;
};

export type PrimaryRpcProvisionResult = {
  key: string;
  chainId: number;
  contracts: CompleteRpcContractAddresses;
  entityRegistryDeploymentBlock: number;
  deployed: boolean;
};

type ProvisionedRpcStack = Pick<
  PrimaryRpcProvisionResult,
  'contracts' | 'entityRegistryDeploymentBlock'
> & {
  tokenRegistry: PersistedJTokenInfo[];
  /** Reference record of a stack this stand just deployed; absent keeps the configured record. */
  tokens?: ReturnType<typeof encodeUsdReferenceTokensRecord>;
};

const persistableTokenRegistry = (tokens: readonly JTokenInfo[], code: string): PersistedJTokenInfo[] => {
  if (tokens.length === 0) throw new Error(`${code}_EMPTY`);
  const ids = new Set<number>();
  const addresses = new Set<string>();
  return [...tokens]
    .sort((left, right) => left.tokenId - right.tokenId)
    .map((token, index) => {
      const address = String(token.address || '').trim().toLowerCase();
      if (!Number.isSafeInteger(token.tokenId) || token.tokenId < 1 || ids.has(token.tokenId)) {
        throw new Error(`${code}_${String(index)}_ID`);
      }
      if (
        !Number.isSafeInteger(token.decimals) || token.decimals < 0 || token.decimals > 255 ||
        ![0, 1, 2].includes(token.tokenType) || token.externalTokenId < 0n ||
        !/^0x[0-9a-f]{40}$/.test(address) || addresses.has(address)
      ) {
        throw new Error(`${code}_${String(index)}_IDENTITY`);
      }
      ids.add(token.tokenId);
      addresses.add(address);
      return {
        symbol: token.symbol,
        name: token.name,
        address,
        decimals: token.decimals,
        tokenId: token.tokenId,
        tokenType: token.tokenType,
        externalTokenId: token.externalTokenId.toString(),
      };
    });
};

export const requirePersistedTokenRegistry = (value: unknown, code: string): PersistedJTokenInfo[] => {
  if (!Array.isArray(value)) throw new Error(`${code}_MISSING`);
  return persistableTokenRegistry(value.map((raw, index) => {
    const token = requireBoundaryRecord(raw, `${code}_${String(index)}`);
    const externalTokenId = String(token['externalTokenId']);
    if (!/^(0|[1-9][0-9]*)$/.test(externalTokenId)) {
      throw new Error(`${code}_${String(index)}_EXTERNAL_ID`);
    }
    return {
      symbol: String(token['symbol'] || ''),
      name: String(token['name'] || ''),
      address: String(token['address'] || ''),
      decimals: Number(token['decimals']),
      tokenId: Number(token['tokenId']),
      tokenType: Number(token['tokenType']) as 0 | 1 | 2,
      externalTokenId: BigInt(externalTokenId),
    };
  }), code);
};

const LOCAL_TESTNET_BLOCK_TIME_MS = 10_000;

const requireLocalAnvilRpcUrl = (rawUrl: string): string => {
  const url = new URL(rawUrl);
  const hostname = url.hostname.toLowerCase();
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1')
  ) {
    throw new Error(`LOCAL_ANVIL_RESET_RPC_FORBIDDEN:${rawUrl}`);
  }
  return url.toString();
};

const resetLocalAnvilRpc = async (rawUrl: string): Promise<void> => {
  const rpcUrl = requireLocalAnvilRpcUrl(rawUrl);
  const chainId = await readRpcChainId(rpcUrl);
  if (!DEV_CHAIN_IDS.has(chainId)) throw new Error(`LOCAL_ANVIL_RESET_CHAIN_FORBIDDEN:${chainId}`);
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anvil_reset', params: [] }),
  });
  if (!response.ok) throw new Error(`LOCAL_ANVIL_RESET_HTTP_${response.status}:${rpcUrl}`);
  const payload = await response.json() as { error?: { message?: string } };
  if (payload.error) {
    throw new Error(`LOCAL_ANVIL_RESET_FAILED:${rpcUrl}:${payload.error.message || 'unknown'}`);
  }
};

export const resetLocalAnvilChains = async (
  config: OrchestratorJurisdictionsConfig,
): Promise<void> => {
  if (config.attachExisting) throw new Error('ATTACH_EXISTING_RESET_FORBIDDEN');
  const rpcUrls = new Set(
    [...Object.values(config.rpcUrls ?? {}), config.rpc2Url]
      .map(value => String(value || '').trim())
      .filter(Boolean),
  );
  if (rpcUrls.size === 0) throw new Error('LOCAL_ANVIL_RESET_RPC_MISSING');
  const configPath = existsSync(config.shardJurisdictionsPath)
    ? config.shardJurisdictionsPath
    : resolveJurisdictionsJsonPath();
  const payload = existsSync(configPath)
    ? parseShardJurisdictions(readFileSync(configPath, 'utf8'), 'LOCAL_ANVIL_RESET_CONFIG_INVALID')
    : {};
  const nativeUrls = new Set<string>();
  for (const jurisdiction of Object.values(payload.jurisdictions ?? {})) {
    if (jurisdiction.mode !== 'tron') continue;
    const configured = { ...config.rpcUrls, ...(config.rpc2Url ? { 2: config.rpc2Url } : {}) };
    const jurisdictionRpc = String(jurisdiction.rpc || '').trim();
    for (const [index, rpcUrl] of Object.entries(configured)) {
      if (jurisdictionRpc === rpcPublicPath(Number(index)) ||
          normalizeLoopbackUrl(jurisdictionRpc) === normalizeLoopbackUrl(rpcUrl)) {
        nativeUrls.add(normalizeLoopbackUrl(rpcUrl));
      }
    }
  }
  await Promise.all([...rpcUrls]
    .filter(rpcUrl => !nativeUrls.has(normalizeLoopbackUrl(rpcUrl)))
    .map(resetLocalAnvilRpc));
};

const resolveRepoJurisdictionsJsonPath = (): string => {
  const repoUrl = new URL('../../../../jurisdictions/jurisdictions.json', import.meta.url);
  return resolve(decodeURIComponent(repoUrl.pathname));
};

const rpcPublicPath = (index: number): string => index <= 1 ? '/rpc' : `/rpc${index}`;

const resolvePublicRpcPath = (
  config: OrchestratorJurisdictionsConfig,
  key: string,
  jurisdiction: HubJurisdictionEntry,
): string => {
  const rpc = String(jurisdiction.rpc || '').trim();
  const url = URL.canParse(rpc) ? new URL(rpc) : null;
  const loopback = isLoopbackUrl(rpc);
  if (url && (url.protocol === 'http:' || url.protocol === 'https:') && !loopback) return rpc;
  const normalizedRpc = normalizeLoopbackUrl(rpc);
  const rpcUrls = config.rpcUrls ?? {
    1: '',
    2: config.rpc2Url,
  };
  for (const [rawIndex, rawUrl] of Object.entries(rpcUrls)) {
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 1 || index > 8 || !rawUrl) continue;
    if (rpc === rpcPublicPath(index) ||
        (loopback && url && (url.protocol === 'http:' || url.protocol === 'https:') &&
          normalizedRpc === normalizeLoopbackUrl(rawUrl))) {
      return rpcPublicPath(index);
    }
  }

  throw new Error(`JURISDICTION_PUBLIC_RPC_UNMAPPED:${key}:${rpc}`);
};

// jurisdictions.json carries deployed contract addresses and the token
// registry: a crash mid-write must leave the previous complete file, never a
// truncated one.
// One serializer for the file. Key insertion order is kept (no canonical
// sort): readers may take the first jurisdiction entry.
const formatJurisdictionsFile = (payload: unknown): string => `${JSON.stringify(payload, null, 2)}\n`;

const writeJurisdictionsFileAtomic = (path: string, body: string): void => {
  const tmpPath = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmpPath, 'w');
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, path);
};

export const readShardJurisdictions = (config: OrchestratorJurisdictionsConfig): string => {
  if (config.attachExisting?.recordText) return config.attachExisting.recordText;
  if (!existsSync(config.shardJurisdictionsPath)) {
    throw new Error(`JURISDICTIONS_JSON_MISSING path=${config.shardJurisdictionsPath}`);
  }
  const shard = readFileSync(config.shardJurisdictionsPath, 'utf8');
  try {
    const shardPayload = parseShardJurisdictions(shard, `JURISDICTIONS_VERSION_SYNC_INVALID:path=${config.shardJurisdictionsPath}`);
    if (config.attachExisting) return shard;
    const canonicalPath = resolveJurisdictionsJsonPath();
    const canonical = existsSync(canonicalPath) ? readFileSync(canonicalPath, 'utf8') : '';
    const canonicalVersion = canonical
      ? String(parseShardJurisdictions(canonical, `JURISDICTIONS_VERSION_SYNC_INVALID:path=${canonicalPath}`)['version'] || '').trim() || '1'
      : String(shardPayload.version || '').trim() || '1';
    const shardVersion = String(shardPayload.version || '').trim();
    if (shardVersion !== canonicalVersion) {
      shardPayload.version = canonicalVersion;
      const next = formatJurisdictionsFile(shardPayload);
      writeJurisdictionsFileAtomic(config.shardJurisdictionsPath, next);
      return next;
    }
  } catch (error) {
    throw new Error(
      `JURISDICTIONS_VERSION_SYNC_INVALID:path=${config.shardJurisdictionsPath}:` +
      `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return shard;
};

export const hasShardRpc2Jurisdiction = (config: OrchestratorJurisdictionsConfig): boolean => {
  if (!existsSync(config.shardJurisdictionsPath)) return false;
  try {
    const payload = parseShardJurisdictions(
      readFileSync(config.shardJurisdictionsPath, 'utf8'),
      `SHARD_JURISDICTIONS_INVALID:path=${config.shardJurisdictionsPath}`,
    );
    return Object.entries(payload.jurisdictions ?? {}).some(([key, jurisdiction]) =>
      Boolean(
        jurisdiction?.contracts?.depository &&
        jurisdiction?.contracts?.entityRegistry &&
        isRpc2Jurisdiction(config, key, jurisdiction),
      ),
    );
  } catch (error) {
    throw new Error(
      `SHARD_JURISDICTIONS_INVALID:path=${config.shardJurisdictionsPath}:` +
      `${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }
};

export const resolvePrimaryHubJurisdiction = (config: OrchestratorJurisdictionsConfig): PrimaryHubJurisdiction | null => {
  if (!existsSync(config.shardJurisdictionsPath)) return null;
  try {
    const payload = parseShardJurisdictions(
      readFileSync(config.shardJurisdictionsPath, 'utf8'),
      `SHARD_JURISDICTIONS_INVALID:path=${config.shardJurisdictionsPath}`,
    );
    return selectPrimaryHubJurisdiction(payload, config);
  } catch (error) {
    throw new Error(
      `SHARD_JURISDICTIONS_INVALID:path=${config.shardJurisdictionsPath}:` +
      `${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }
};

const readRpcChainId = async (rpcUrl: string, signal?: AbortSignal): Promise<number> => {
  const response = await fetch(rpcUrl, {
    ...(signal ? { signal } : {}),
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  });
  if (!response.ok) {
    throw new Error(`RPC_CHAIN_ID_HTTP_${response.status}`);
  }
  const payload = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (payload.error) throw new Error(`RPC_CHAIN_ID_ERROR:${payload.error.message || 'unknown'}`);
  const result = payload.result;
  const chainId = requireBoundaryUint(
    typeof result === 'string' && /^0x[0-9a-f]+$/i.test(result) ? BigInt(result) : result,
    'RPC_CHAIN_ID_INVALID',
  );
  if (chainId === 0) throw new Error('RPC_CHAIN_ID_INVALID:0');
  return chainId;
};

const requireCompleteRpcContracts = (
  contracts: RpcContractAddresses | null | undefined,
  context: string,
): CompleteRpcContractAddresses => {
  const invalid = REQUIRED_RPC_CONTRACT_KEYS.filter((key) =>
    !/^0x[0-9a-fA-F]{40}$/.test(String(contracts?.[key] || '')));
  if (invalid.length > 0) throw new Error(`${context}_CONTRACTS_INVALID:${invalid.join(',')}`);
  return Object.fromEntries(
    REQUIRED_RPC_CONTRACT_KEYS.map((key) => [key, String(contracts?.[key])]),
  ) as CompleteRpcContractAddresses;
};

const requireEntityRegistryDeploymentBlock = (value: unknown, context: string): number => {
  const block = Number(value);
  if (!Number.isSafeInteger(block) || block < 1) {
    throw new Error(`${context}_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:${String(value)}`);
  }
  return block;
};

export const assertDeterministicRpcStackAddresses = (
  primary: RpcContractAddresses,
  secondary: RpcContractAddresses,
): void => {
  const mismatches = REQUIRED_RPC_CONTRACT_KEYS.filter(key =>
    String(primary[key] || '').toLowerCase() !== String(secondary[key] || '').toLowerCase());
  if (mismatches.length > 0) {
    throw new Error(`CROSS_CHAIN_CONTRACT_ADDRESS_MISMATCH:${mismatches.join(',')}`);
  }
};

const deployRpcStack = async (
  rpcUrl: string,
  chainId: number,
): Promise<ProvisionedRpcStack> => {
  const adapter: JAdapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl });
  let contracts: CompleteRpcContractAddresses | undefined;
  let entityRegistryDeploymentBlock: number | undefined;
  let tokenRegistry: PersistedJTokenInfo[] | undefined;
  let tokens: ProvisionedRpcStack['tokens'];
  let deploymentError: unknown;
  try {
    await adapter.deployStack();
    contracts = requireCompleteRpcContracts(adapter.addresses, 'PRIMARY_RPC_DEPLOYED');
    entityRegistryDeploymentBlock = requireEntityRegistryDeploymentBlock(
      adapter.entityRegistryDeploymentBlock,
      'PRIMARY_RPC_DEPLOYED',
    );
    const deployedTokens = await adapter.getTokenRegistry();
    tokenRegistry = persistableTokenRegistry(deployedTokens, 'PRIMARY_RPC_DEPLOYED_TOKEN_REGISTRY');
    // This stand deployed the development catalog, so it records which contract
    // is which reference asset in the same `tokens` record a production stack carries.
    if (DEV_CHAIN_IDS.has(chainId)) {
      tokens = encodeUsdReferenceTokensRecord(devCatalogUsdReferenceTokens({ chainId }, deployedTokens));
    }
  } catch (error) {
    deploymentError = error;
  }
  try {
    await adapter.close();
  } catch (closeError) {
    if (deploymentError !== undefined) {
      throw new AggregateError([deploymentError, closeError], 'PRIMARY_RPC_DEPLOY_AND_CLOSE_FAILED');
    }
    throw closeError;
  }
  if (deploymentError !== undefined) throw deploymentError;
  if (!contracts) throw new Error('PRIMARY_RPC_DEPLOYED_CONTRACTS_MISSING');
  if (entityRegistryDeploymentBlock === undefined) {
    throw new Error('PRIMARY_RPC_DEPLOYED_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_MISSING');
  }
  if (!tokenRegistry) throw new Error('PRIMARY_RPC_DEPLOYED_TOKEN_REGISTRY_MISSING');
  return { contracts, entityRegistryDeploymentBlock, tokenRegistry, ...(tokens ? { tokens } : {}) };
};

const persistPrimaryRpcStack = (
  config: OrchestratorJurisdictionsConfig,
  payload: ShardJurisdictionsFile,
  key: string,
  rpcUrl: string,
  chainId: number,
  contracts: CompleteRpcContractAddresses,
  entityRegistryDeploymentBlock: number,
  tokenRegistry: PersistedJTokenInfo[],
  tokens: ProvisionedRpcStack['tokens'],
): void => {
  const jurisdictions = payload.jurisdictions;
  const jurisdiction = jurisdictions?.[key];
  if (!jurisdictions || !jurisdiction) throw new Error(`PRIMARY_RPC_JURISDICTION_MISSING:${key}`);
  jurisdictions[key] = {
    ...jurisdiction,
    chainId,
    entityRegistryDeploymentBlock,
    tokenRegistry,
    ...(tokens ? { tokens } : {}),
    rpc: toPublicRpcUrl(rpcUrl, '/rpc'),
    contracts: { ...(jurisdiction.contracts ?? {}), ...contracts },
  };
  const updatedAt = new Date().toISOString();
  payload['lastUpdated'] = updatedAt;
  const version = String(payload.version || '').trim() || '1';
  const networkVersion = computeJurisdictionsNetworkVersion(payload, version);
  payload['deployVersion'] = networkVersion;
  payload['networkVersion'] = networkVersion;
  writeJurisdictionsFileAtomic(config.shardJurisdictionsPath, formatJurisdictionsFile(payload));
};

async function attachExistingRpcStack(
  config: OrchestratorJurisdictionsConfig,
  keys: AttachExistingJurisdictions,
  mode: 'rpc' | 'tron',
): Promise<PrimaryRpcProvisionResult> {
  const raw = keys.recordText ?? readFileSync(config.shardJurisdictionsPath, 'utf8');
  const records = parseShardJurisdictions(raw, 'ATTACH_EXISTING').jurisdictions;
  const primary = records?.[keys.primaryKey];
  const native = records?.[keys.nativeKey];
  if (primary?.['status'] !== 'active' || primary.mode !== 'rpc' || !primary.chainId || isTronChainId(primary.chainId) ||
      native?.['status'] !== 'active' || native.mode !== 'tron' || !native.chainId || native.chainId === primary.chainId) {
    throw new Error('ATTACH_EXISTING_JURISDICTION_PAIR_INVALID');
  }
  const key = mode === 'rpc' ? keys.primaryKey : keys.nativeKey;
  const entry = mode === 'rpc' ? primary : native;
  const rpcUrl = mode === 'rpc' ? config.rpcUrls?.[1] : config.rpc2Url;
  if (!rpcUrl) throw new Error(`ATTACH_EXISTING_RPC_URL_MISSING:${key}`);
  const contracts = requireCompleteRpcContracts(entry.contracts, 'ATTACH_EXISTING');
  const entityRegistryDeploymentBlock = requireEntityRegistryDeploymentBlock(entry.entityRegistryDeploymentBlock, 'ATTACH_EXISTING');
  const chainId = await readRpcChainId(rpcUrl, AbortSignal.timeout(2_000));
  if (chainId !== entry.chainId) {
    throw new Error(`ATTACH_EXISTING_CHAIN_ID_MISMATCH:${key}:expected=${entry.chainId}:actual=${chainId}`);
  }
  await assertCanonicalRpcContractStack(rpcUrl, contracts, 'ATTACH_EXISTING', 2_000, mode);
  return { key, chainId, contracts, entityRegistryDeploymentBlock, deployed: false };
}

export const provisionPrimaryRpcJurisdictionStack = async (
  config: OrchestratorJurisdictionsConfig,
): Promise<PrimaryRpcProvisionResult> => {
  if (config.attachExisting) return attachExistingRpcStack(config, config.attachExisting, 'rpc');
  if (!existsSync(config.shardJurisdictionsPath)) {
    throw new Error(`PRIMARY_RPC_JURISDICTIONS_MISSING:${config.shardJurisdictionsPath}`);
  }
  const payload = parseShardJurisdictions(
    readFileSync(config.shardJurisdictionsPath, 'utf8'),
    `PRIMARY_RPC_JURISDICTIONS_INVALID:path=${config.shardJurisdictionsPath}`,
  );
  const primary = selectPrimaryHubJurisdiction(payload, config);
  if (!primary) throw new Error('PRIMARY_RPC_JURISDICTION_UNRESOLVED');
  const jurisdiction = payload.jurisdictions?.[primary.key];
  if (!jurisdiction) throw new Error(`PRIMARY_RPC_JURISDICTION_MISSING:${primary.key}`);
  const blockTimeChanged = jurisdiction['blockTimeMs'] !== LOCAL_TESTNET_BLOCK_TIME_MS;
  jurisdiction['blockTimeMs'] = LOCAL_TESTNET_BLOCK_TIME_MS;
  const rpcUrl = String(config.rpcUrls?.[1] || '').trim();
  if (!rpcUrl) throw new Error('PRIMARY_RPC_URL_MISSING');
  const chainId = await readRpcChainId(rpcUrl);
  if (jurisdiction.chainId !== undefined && Number(jurisdiction.chainId) !== chainId) {
    throw new Error(`PRIMARY_RPC_CHAIN_ID_MISMATCH:configured=${String(jurisdiction.chainId)}:actual=${chainId}`);
  }
  const missingCode = await findMissingRpcContractCode(rpcUrl, jurisdiction.contracts);
  if (missingCode.length !== 0 && missingCode.length !== REQUIRED_RPC_CONTRACT_KEYS.length) {
    throw new Error(`PRIMARY_RPC_PARTIAL_STACK_CORRUPTION:${missingCode.join(',')}`);
  }
  const deployed = missingCode.length > 0;
  const configuredDeploymentBlockMissing = jurisdiction.entityRegistryDeploymentBlock === undefined;
  const provisioned = deployed
    ? await deployRpcStack(rpcUrl, chainId)
    : {
        contracts: requireCompleteRpcContracts(jurisdiction.contracts, 'PRIMARY_RPC_CONFIGURED'),
        entityRegistryDeploymentBlock: configuredDeploymentBlockMissing
          ? await findRpcContractDeploymentBlock(
              rpcUrl,
              String(jurisdiction.contracts?.entityRegistry || ''),
              'PRIMARY_RPC_ENTITY_REGISTRY_DEPLOYMENT',
            )
          : requireEntityRegistryDeploymentBlock(
              jurisdiction.entityRegistryDeploymentBlock,
              'PRIMARY_RPC_CONFIGURED',
            ),
        tokenRegistry: requirePersistedTokenRegistry(
          jurisdiction['tokenRegistry'],
          'PRIMARY_RPC_CONFIGURED_TOKEN_REGISTRY',
        ),
      };
  const { contracts, entityRegistryDeploymentBlock, tokenRegistry } = provisioned;
  const tokens = 'tokens' in provisioned ? provisioned.tokens : undefined;
  await assertCanonicalRpcContractStack(rpcUrl, contracts, 'PRIMARY_RPC');
  if (deployed || configuredDeploymentBlockMissing || blockTimeChanged) {
    persistPrimaryRpcStack(
      config,
      payload,
      primary.key,
      rpcUrl,
      chainId,
      contracts,
      entityRegistryDeploymentBlock,
      tokenRegistry,
      tokens,
    );
  }
  return { key: primary.key, chainId, contracts, entityRegistryDeploymentBlock, deployed };
};

export function deployRpc2JurisdictionStack(
  config: OrchestratorJurisdictionsConfig & { attachExisting: AttachExistingJurisdictions },
): Promise<PrimaryRpcProvisionResult>;
export function deployRpc2JurisdictionStack(config: OrchestratorJurisdictionsConfig): Promise<void>;
export async function deployRpc2JurisdictionStack(config: OrchestratorJurisdictionsConfig): Promise<void | PrimaryRpcProvisionResult> {
  if (config.attachExisting) return attachExistingRpcStack(config, config.attachExisting, 'tron');
  if (!config.rpc2Url) return;
  const startedAt = Date.now();
  const current: ShardJurisdictionsFile = existsSync(config.shardJurisdictionsPath)
    ? parseShardJurisdictions(
        readFileSync(config.shardJurisdictionsPath, 'utf8'),
        `SHARD_JURISDICTIONS_INVALID:path=${config.shardJurisdictionsPath}`,
      )
    : {};
  const jurisdictions = current.jurisdictions ?? {};
  const existing = jurisdictions['tron'];
  const nativeTron = existing?.mode === 'tron';
  if (nativeTron) {
    if (existing.chainId === undefined) throw new Error('RPC2_NATIVE_CHAIN_ID_MISSING');
    requireCompleteRpcContracts(existing.contracts, 'RPC2_NATIVE_CONFIGURED');
    requireEntityRegistryDeploymentBlock(existing.entityRegistryDeploymentBlock, 'RPC2_NATIVE_CONFIGURED');
    requirePersistedTokenRegistry(existing['tokenRegistry'], 'RPC2_NATIVE_CONFIGURED_TOKEN_REGISTRY');
  }
  const chainId = await readRpcChainId(config.rpc2Url);
  const primary = selectPrimaryHubJurisdiction(current, config);
  if (!primary) throw new Error('RPC2_PRIMARY_JURISDICTION_UNRESOLVED');
  const primaryJurisdiction = jurisdictions[primary.key];
  const primaryChainId = Number(primaryJurisdiction?.chainId);
  if (!Number.isSafeInteger(primaryChainId) || primaryChainId <= 0) {
    throw new Error(`RPC2_PRIMARY_CHAIN_ID_INVALID:${String(primaryJurisdiction?.chainId)}`);
  }
  if (primaryChainId === chainId) {
    throw new Error(`RPC2_STACK_DOMAIN_COLLISION:chainId=${chainId}`);
  }
  if (existing?.chainId !== undefined && Number(existing.chainId) !== chainId) {
    throw new Error(`RPC2_CHAIN_ID_MISMATCH:configured=${String(existing.chainId)}:actual=${chainId}`);
  }
  const missingCode = await findMissingRpcContractCode(config.rpc2Url, existing?.contracts);
  if (missingCode.length !== 0 && missingCode.length !== REQUIRED_RPC_CONTRACT_KEYS.length) {
    throw new Error(`RPC2_PARTIAL_STACK_CORRUPTION:${missingCode.join(',')}`);
  }
  if (nativeTron && missingCode.length > 0) {
    throw new Error(`RPC2_NATIVE_STACK_CODE_MISSING:${missingCode.join(',')}`);
  }
  const provisioned = missingCode.length === 0
    ? {
        contracts: requireCompleteRpcContracts(existing?.contracts, 'RPC2_CONFIGURED'),
        entityRegistryDeploymentBlock: existing?.entityRegistryDeploymentBlock === undefined
          ? await findRpcContractDeploymentBlock(
              config.rpc2Url,
              String(existing?.contracts?.entityRegistry || ''),
              'RPC2_ENTITY_REGISTRY_DEPLOYMENT',
            )
          : requireEntityRegistryDeploymentBlock(
              existing.entityRegistryDeploymentBlock,
              'RPC2_CONFIGURED',
            ),
        tokenRegistry: requirePersistedTokenRegistry(
          existing?.['tokenRegistry'],
          'RPC2_CONFIGURED_TOKEN_REGISTRY',
        ),
      }
    : await deployRpcStack(config.rpc2Url, chainId);
  const { contracts, entityRegistryDeploymentBlock, tokenRegistry } = provisioned;
  const tokens = 'tokens' in provisioned ? provisioned.tokens : undefined;
  await assertCanonicalRpcContractStack(config.rpc2Url, contracts, 'RPC2', 2_000, nativeTron ? 'tron' : 'rpc');
  const primaryContracts = requireCompleteRpcContracts(
    jurisdictions[primary.key]?.contracts as RpcContractAddresses | undefined,
    'RPC2_PRIMARY_CONFIGURED',
  );
  if (!nativeTron) assertDeterministicRpcStackAddresses(primaryContracts, contracts);
  const updatedAt = new Date().toISOString();
  jurisdictions['tron'] = {
    ...(jurisdictions['tron'] ?? {}),
    name: nativeTron ? String(existing.name || 'Tron') : 'Tron',
    chainId,
    entityRegistryDeploymentBlock,
    tokenRegistry,
    ...(tokens ? { tokens } : {}),
    rpc: toPublicRpcUrl(config.rpc2Url, '/rpc2'),
    blockTimeMs: nativeTron ? 3_000 : LOCAL_TESTNET_BLOCK_TIME_MS,
    explorer: '',
    currency: 'TRX',
    status: 'active',
    description: nativeTron
      ? 'Native TVM jurisdiction with verified configured contracts'
      : 'Second local EVM chain used to simulate Tron cross-jurisdiction swaps',
    contracts: {
      ...(jurisdictions['tron']?.contracts ?? {}),
      ...contracts,
    },
  };
  const nextPayload: ShardJurisdictionsFile = {
    version: String(current.version || '').trim() || '1',
    lastUpdated: updatedAt,
    jurisdictions,
    defaults: current.defaults ?? {
      timeout: 30000,
      retryAttempts: 3,
      gasLimit: 1000000,
    },
  };
  const networkVersion = computeJurisdictionsNetworkVersion(nextPayload, String(nextPayload.version || '1'));
  nextPayload['deployVersion'] = networkVersion;
  nextPayload['networkVersion'] = networkVersion;
  writeJurisdictionsFileAtomic(config.shardJurisdictionsPath, formatJurisdictionsFile(nextPayload));
  console.log(
    `RPC2_JURISDICTION_READY chainId=${chainId} rpc=${config.rpc2Url} ` +
    `deployed=${missingCode.length > 0 ? 'yes' : 'no'} ms=${Date.now() - startedAt}`,
  );
}

const assertPublicActiveRpcDeploymentMetadata = (
  key: string,
  jurisdiction: HubJurisdictionEntry,
): void => {
  const status = String(jurisdiction['status'] ?? 'active').trim().toLowerCase();
  const hasRpc = String(jurisdiction.rpc ?? '').trim().length > 0;
  const hasConfiguredContract = Object.values(jurisdiction.contracts ?? {})
    .some((value) => String(value ?? '').trim().length > 0);
  if (status !== 'active' || !hasRpc || !hasConfiguredContract) return;

  const invalidContracts = REQUIRED_RPC_CONTRACT_KEYS.filter((contractKey) =>
    !/^0x[0-9a-fA-F]{40}$/.test(String(jurisdiction.contracts?.[contractKey] ?? '')));
  if (invalidContracts.length > 0) {
    throw new Error(
      `PUBLIC_RPC_JURISDICTION_CONTRACT_STACK_INVALID:${key}:${invalidContracts.join(',')}`,
    );
  }

  const deploymentBlock = Number(jurisdiction.entityRegistryDeploymentBlock);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1) {
    throw new Error(
      `PUBLIC_RPC_JURISDICTION_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:${key}:` +
      String(jurisdiction.entityRegistryDeploymentBlock),
    );
  }
};

export const toPublicJurisdictionsPayload = (
  config: OrchestratorJurisdictionsConfig,
  raw: string,
): string => {
  const parsed = parseShardJurisdictions(raw, 'PUBLIC_JURISDICTIONS_JSON_INVALID');
  if (!parsed || typeof parsed !== 'object' || !parsed.jurisdictions) return raw;
  // A deployment that serves only valueless chains holds no real funds, so its
  // wallets may drop retired-deployment state without asking (keys are kept).
  // One real-funds chain keeps every wallet of the deployment fail-closed.
  const chainIds = Object.values(parsed.jurisdictions).map(entry => Number((entry as { chainId?: unknown })?.chainId));
  parsed['storageSchemaVersion'] = STORAGE_SCHEMA_VERSION;
  parsed['ephemeralTestnet'] = config.ephemeralTestnet === true
    || (chainIds.length > 0 && chainIds.every(chainId => VALUELESS_CHAIN_IDS.has(chainId)));
  for (const [key, jurisdiction] of Object.entries(parsed.jurisdictions)) {
    if (!jurisdiction || typeof jurisdiction !== 'object') continue;
    const pair = config.attachExisting;
    if (pair && key !== pair.primaryKey && key !== pair.nativeKey) {
      delete parsed.jurisdictions[key];
      continue;
    }
    assertPublicActiveRpcDeploymentMetadata(key, jurisdiction);
    if (pair) {
      // An operator's endpoint may carry a paid key, so wallets reach both chains through this server.
      jurisdiction.rpc = rpcPublicPath(key === pair.primaryKey ? 1 : 2);
    } else {
      const defaultRpcPath = resolvePublicRpcPath(config, key, jurisdiction);
      jurisdiction.rpc = toPublicRpcUrl(String(jurisdiction.rpc || defaultRpcPath), defaultRpcPath);
    }
    if (jurisdiction['mode'] === 'tron') {
      const host = nativeRestProxyHost(Number(jurisdiction.chainId));
      jurisdiction['tronFullHost'] = host;
      jurisdiction['tronSolidityHost'] = host;
    }
  }
  // Only now does the payload name exactly the chains, and the kind of network, that wallets see.
  const networkVersion = computeJurisdictionsNetworkVersion(parsed, String(parsed.version || '1'));
  parsed['deployVersion'] = networkVersion;
  parsed['networkVersion'] = networkVersion;
  return `${JSON.stringify(parsed, null, 2)}\n`;
};

export const seedShardJurisdictions = (config: OrchestratorJurisdictionsConfig): void => {
  if (config.attachExisting) throw new Error('ATTACH_EXISTING_SEED_FORBIDDEN');
  const canonicalPath = resolveJurisdictionsJsonPath();
  const seedPath = existsSync(canonicalPath) ? canonicalPath : resolveRepoJurisdictionsJsonPath();
  if (!existsSync(seedPath)) {
    throw new Error(`JURISDICTIONS_SEED_MISSING canonical=${canonicalPath} repo=${resolveRepoJurisdictionsJsonPath()}`);
  }
  const rawSeed = readFileSync(seedPath, 'utf8');
  const seed = config.ephemeralTestnet === true
    ? isolateEphemeralJurisdictions(config, rawSeed)
    : rawSeed;
  mkdirSync(dirname(config.shardJurisdictionsPath), { recursive: true });
  writeJurisdictionsFileAtomic(config.shardJurisdictionsPath, seed);
};

/**
 * An isolated E2E shard owns only its local RPC domains. Importing an unrelated
 * public chain would make deterministic local tests depend on Internet latency
 * and could halt an otherwise healthy wallet when that external RPC times out.
 */
export const isolateEphemeralJurisdictions = (
  config: OrchestratorJurisdictionsConfig,
  raw: string,
): string => {
  const payload = parseShardJurisdictions(raw, 'EPHEMERAL_JURISDICTIONS_INVALID');
  const primary = selectPrimaryHubJurisdiction(payload, config);
  if (!primary) throw new Error('EPHEMERAL_PRIMARY_JURISDICTION_UNRESOLVED');
  for (const [key, jurisdiction] of Object.entries(payload.jurisdictions ?? {})) {
    if (key === primary.key || isRpc2Jurisdiction(config, key, jurisdiction)) continue;
    if (String(jurisdiction['status'] ?? 'active').trim().toLowerCase() === 'active') {
      jurisdiction['status'] = 'pending';
    }
  }
  return `${JSON.stringify(payload, null, 2)}\n`;
};

export const syncCanonicalJurisdictionsFromShard = (config: OrchestratorJurisdictionsConfig): void => {
  if (config.attachExisting) throw new Error('ATTACH_EXISTING_SYNC_FORBIDDEN');
  const canonicalPath = resolveJurisdictionsJsonPath();
  if (resolve(canonicalPath) === resolve(config.shardJurisdictionsPath)) return;
  const payload = readShardJurisdictions(config);
  mkdirSync(dirname(canonicalPath), { recursive: true });
  writeJurisdictionsFileAtomic(canonicalPath, payload);
};
