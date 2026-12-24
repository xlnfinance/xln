import { readFile, writeFile, mkdir } from 'fs/promises';
import { dirname } from 'path';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { JAdapter } from '../../../../jurisdiction/adapter';
import { normalizeJurisdictionKey, selectWritableJurisdictionKey, type WritableJurisdictionEntry } from '../../../../jurisdiction/machine/config/jurisdiction-key';
import { resolveJurisdictionsJsonPath } from '../../../../jurisdiction/adapter/jurisdictions-path';
import { computeJurisdictionsNetworkVersion } from '../../../../jurisdiction/adapter/kernel/jurisdictions-version';
import { toPublicRpcUrl } from '../../../network/p2p/loopback-url';
import { createStructuredLogger } from '../../../../support/logger';
import { decodeJurisdictionTransport, validateJurisdictionsDataValue } from '../../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { getJReplicaByJurisdictionRef, getJurisdictionIdentityRef } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { safeStringify } from '../../../../protocol/serialization';
import { isRecord } from '../utils';

const serverLog = createStructuredLogger('server');

const normalizeJurisdictionDisplayName = (value: unknown): string =>
  String(value || '').trim();

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && !Array.isArray(value);

export type UpdatedRuntimeJurisdiction = {
  key: string;
  name: string;
  blockTimeMs: number;
};

export const updateJurisdictionsJson = async (
  contracts: JAdapter['addresses'],
  rpcUrl?: string,
  chainIdOverride?: number,
  targetKeyOverride?: string,
  entityRegistryDeploymentBlockOverride?: number,
  /** Reference record of the stack this server just deployed; absent keeps the existing record. */
  deployedTokens?: Record<string, unknown>,
): Promise<UpdatedRuntimeJurisdiction | null> => {
  const entityRegistryDeploymentBlock = Number(entityRegistryDeploymentBlockOverride);
  if (!Number.isSafeInteger(entityRegistryDeploymentBlock) || entityRegistryDeploymentBlock < 1) {
    throw new Error(
      `JURISDICTIONS_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:${String(entityRegistryDeploymentBlockOverride)}`,
    );
  }
  try {
    const canonicalPath = resolveJurisdictionsJsonPath();
    const publicRpc = toPublicRpcUrl(String(process.env['PUBLIC_RPC'] || rpcUrl || '/rpc'));
    await mkdir(dirname(canonicalPath), { recursive: true });

    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(canonicalPath, 'utf-8'));
      data = validateJurisdictionsDataValue(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      data = {};
    }
    const updatedAt = new Date().toISOString();
    data['version'] = String(data['version'] || '').trim() || '1';
    data['lastUpdated'] = updatedAt;
    if (data['defaults'] !== undefined && !isPlainRecord(data['defaults'])) {
      throw new Error('JURISDICTIONS_DEFAULTS_INVALID');
    }
    const defaults = data['defaults'] ?? {
      timeout: 30000,
      retryAttempts: 3,
      gasLimit: 1_000_000,
      rebalancePolicyUsd: {
        r2cRequestSoftLimit: 500,
        hardLimit: 10_000,
        maxFee: 15,
      },
    };
    defaults['rebalancePolicyUsd'] = defaults['rebalancePolicyUsd'] ?? {
      r2cRequestSoftLimit: 500,
      hardLimit: 10_000,
      maxFee: 15,
    };
    data['defaults'] = defaults;
    if (data['testnet']) delete data['testnet'];
    if (data['jurisdictions'] !== undefined && !isPlainRecord(data['jurisdictions'])) {
      throw new Error('JURISDICTIONS_MAP_INVALID');
    }
    const jurisdictions: Record<string, WritableJurisdictionEntry> = Object.fromEntries(
      Object.entries(data['jurisdictions'] ?? {}).map(([key, value]) => {
        if (!isPlainRecord(value)) throw new Error(`JURISDICTION_ENTRY_INVALID:${key}`);
        return [key, value];
      }),
    );
    const rawTargetKeyOverride = String(targetKeyOverride || '').trim();
    const requestedTargetKey = rawTargetKeyOverride ? normalizeJurisdictionKey(rawTargetKeyOverride) : '';
    const existingRequestedKey = requestedTargetKey
      ? Object.keys(jurisdictions).find(key => normalizeJurisdictionKey(key, '') === requestedTargetKey)
      : '';
    const targetKey = existingRequestedKey || requestedTargetKey || selectWritableJurisdictionKey(jurisdictions, undefined, [rpcUrl, publicRpc]);
    const previous = jurisdictions[targetKey] ?? {};
    const displayName = normalizeJurisdictionDisplayName(previous['name']) || targetKey;
    const blockTimeMs = Number(previous['blockTimeMs'] ?? 1_000);
    if (!Number.isSafeInteger(blockTimeMs) || blockTimeMs <= 0) {
      throw new Error(`JURISDICTION_BLOCK_TIME_INVALID:${targetKey}:${String(previous['blockTimeMs'])}`);
    }
    jurisdictions[targetKey] = {
      ...previous,
      name: displayName,
      primary: previous['primary'] ?? true,
      status: previous['status'] ?? 'active',
      chainId: chainIdOverride ?? 31337,
      blockTimeMs,
      explorer: previous['explorer'] ?? '',
      currency: previous['currency'] ?? 'ETH',
      entityRegistryDeploymentBlock,
      rpc: publicRpc,
      rebalancePolicyUsd: previous['rebalancePolicyUsd'] ?? defaults['rebalancePolicyUsd'],
      ...(deployedTokens ? { tokens: deployedTokens } : {}),
      contracts: {
        account: contracts.account,
        depository: contracts.depository,
        entityRegistry: contracts.entityRegistry,
        clauseEvaluator: contracts.clauseEvaluator,
      },
    };
    data['jurisdictions'] = jurisdictions;
    const networkVersion = computeJurisdictionsNetworkVersion(data, String(data['version'] || '1'));
    data['deployVersion'] = networkVersion;
    data['networkVersion'] = networkVersion;

    validateJurisdictionsDataValue(data);
    const payload = safeStringify(data, 2);
    await writeFile(canonicalPath, payload);
    serverLog.info('jurisdictions.updated', { path: canonicalPath });
    return { key: targetKey, name: displayName, blockTimeMs };
  } catch (err) {
    serverLog.error('jurisdictions.update_failed', { error: (err as Error).message });
    throw err;
  }
};

/**
 * The name under which a new store keeps its network, and which its owner signs into the Entity. A node that a person
 * installed takes the published name, so the wallet on it reads as the wallet on the site. Other daemons keep the key
 * that their operator starts them with. A store that knows this contract stack keeps its name, whatever is published later.
 */
export const serverJurisdictionName = (
  env: Pick<RuntimeReplica, 'state'>,
  stack: { chainId: number; contracts: { depository: string } },
  published: { key: string; name: string } | null,
  installedByPerson: boolean,
): string =>
  getJReplicaByJurisdictionRef(env as RuntimeReplica, getJurisdictionIdentityRef(stack))?.name
    ?? (installedByPerson ? published?.name : published?.key) ?? 'primary';

export const readCanonicalJurisdictionsJson = async (): Promise<string> =>
  await readFile(resolveJurisdictionsJsonPath(), 'utf8');

export const buildRuntimeJurisdictionsJson = async (env?: RuntimeReplica | null): Promise<string | null> => {
  if (!env?.state.jReplicas || env.state.jReplicas.size === 0) return null;
  const jurisdictionName = env.activeJurisdiction ?? env.state.jReplicas.keys().next().value;
  if (typeof jurisdictionName !== 'string' || !jurisdictionName) return null;
  const replica = env.state.jReplicas.get(jurisdictionName) as
    | {
        name?: string;
        chainId?: number;
        blockTimeMs?: number;
        rpcs?: string[];
        depositoryAddress?: string;
        entityRegistryAddress?: string;
        entityRegistryDeploymentBlock?: number;
        contracts?: {
          account?: string;
          depository?: string;
          entityRegistry?: string;
          clauseEvaluator?: string;
        };
      }
    | undefined;
  if (!replica) return null;

  const account = String(replica.contracts?.account || '').trim();
  const depository =
    String(replica.contracts?.depository || '').trim();
  const entityRegistry =
    String(replica.contracts?.entityRegistry || '').trim();
  const clauseEvaluator = String(replica.contracts?.clauseEvaluator || '').trim();
  if (!account || !depository || !entityRegistry || !clauseEvaluator) return null;
  const entityRegistryDeploymentBlock = Number(
    replica.entityRegistryDeploymentBlock,
  );
  if (!Number.isSafeInteger(entityRegistryDeploymentBlock) || entityRegistryDeploymentBlock < 1) {
    throw new Error(
      `RUNTIME_JURISDICTION_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:${String(entityRegistryDeploymentBlock)}`,
    );
  }

  const canonical = validateJurisdictionsDataValue(JSON.parse(await readCanonicalJurisdictionsJson()));
  const version = String(canonical['version']);
  const networkVersion = computeJurisdictionsNetworkVersion(canonical, version);
  const entries = canonical['jurisdictions'] as Record<string, Record<string, unknown>>;
  const matches = Object.entries(entries).filter(([, entry]) => entry['chainId'] === replica.chainId &&
    String((entry['contracts'] as Record<string, unknown>)['depository']).toLowerCase() === depository.toLowerCase());
  if (matches.length > 1) throw new Error('JURISDICTION_TRANSPORT_BINDING_AMBIGUOUS');
  const [configuredKey, configured] = matches[0] ?? [];
  const blockTimeMs = replica.blockTimeMs ?? configured?.['blockTimeMs'];
  if (typeof blockTimeMs !== 'number' || !Number.isFinite(blockTimeMs) || blockTimeMs <= 0) {
    throw new Error('RUNTIME_JURISDICTION_BLOCK_TIME_INVALID');
  }
  const transport = configured ? decodeJurisdictionTransport(configured, 'SERVER_JURISDICTION') : {};

  const displayName =
    normalizeJurisdictionDisplayName(replica.name || jurisdictionName) ||
    normalizeJurisdictionDisplayName(jurisdictionName) ||
    'primary';
  const jurisdictionKey = configuredKey ?? normalizeJurisdictionKey(jurisdictionName || displayName);
  const payload = {
    version,
    deployVersion: networkVersion,
    networkVersion,
    lastUpdated: new Date().toISOString(),
    defaults: canonical['defaults'],
    jurisdictions: {
      [jurisdictionKey]: {
        ...transport,
        blockTimeMs,
        currency: configured?.['currency'] ?? 'ETH',
        explorer: configured?.['explorer'] ?? '',
        name: displayName,
        primary: true,
        status: 'active',
        chainId: Number(replica.chainId || 31337),
        entityRegistryDeploymentBlock,
        ...(configured?.['tokens'] ? { tokens: configured['tokens'] } : {}),
        rpc: toPublicRpcUrl(String(process.env['PUBLIC_RPC'] || replica.rpcs?.[0] || '/rpc')),
        contracts: {
          account,
          depository,
          entityRegistry,
          clauseEvaluator,
        },
      },
    },
  };
  return JSON.stringify(payload);
};
