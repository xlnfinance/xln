import { getTokenIdsForJurisdiction } from '../../../account/utils';
import { clearJurisdictionsCache, loadJurisdictions, type JurisdictionsData } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { getJurisdictionIdentityRef } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { isLoopbackUrl, normalizeLoopbackUrl, toPublicRpcUrl } from '../../network/p2p/loopback-url';
import { isRecord } from '../../../support/boundary-guards';

type MeshJurisdictionConfig = {
  name: string;
  chainId: number;
  rpc: string;
  entityRegistryDeploymentBlock: number;
  primary?: boolean;
  blockTimeMs?: number;
  contracts?: {
    depository: string;
    entityRegistry: string;
    account?: string;
    clauseEvaluator?: string;
  };
};

export type ResolvedMeshJurisdictionConfig = MeshJurisdictionConfig & {
  contracts: Required<NonNullable<MeshJurisdictionConfig['contracts']>>;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

// jurisdictions.json is external input even though the loader exposes a
// TypeScript shape. Establish the trusted config exactly once here; callers
// must not select a stronger result type through a generic assertion.
const hasRequiredContracts = (entry: unknown): entry is ResolvedMeshJurisdictionConfig => {
  if (!isRecord(entry) || !isRecord(entry['contracts'])) return false;
  const contracts = entry['contracts'];
  return isNonEmptyString(entry['name'])
    && Number.isSafeInteger(entry['chainId'])
    && Number(entry['chainId']) > 0
    && isNonEmptyString(entry['rpc'])
    && Number.isSafeInteger(entry['entityRegistryDeploymentBlock'])
    && Number(entry['entityRegistryDeploymentBlock']) > 0
    && isNonEmptyString(contracts['account'])
    && isNonEmptyString(contracts['depository'])
    && isNonEmptyString(contracts['entityRegistry'])
    && isNonEmptyString(contracts['clauseEvaluator']);
};

const sameMeshRpc = (left: unknown, right: unknown): boolean => {
  const leftRaw = String(left || '').trim();
  const rightRaw = String(right || '').trim();
  if (!leftRaw || !rightRaw) return false;
  if (leftRaw === rightRaw) return true;
  if (normalizeLoopbackUrl(leftRaw) === normalizeLoopbackUrl(rightRaw)) return true;
  return leftRaw === toPublicRpcUrl(rightRaw, '/rpc') || rightRaw === toPublicRpcUrl(leftRaw, '/rpc');
};

const isPrimaryJurisdiction = (entry: unknown): boolean =>
  isRecord(entry) && entry['primary'] === true;

export const resetMeshJurisdictionsCache = (): void => {
  clearJurisdictionsCache();
};

const attachedJurisdiction = (map: JurisdictionsData['jurisdictions'], role: 'PRIMARY' | 'NATIVE') => {
  if (process.env['XLN_JURISDICTIONS_SHA256'] === undefined) return undefined;
  const key = process.env[`XLN_ATTACHED_${role}_KEY`];
  const chainId = process.env[`XLN_ATTACHED_${role}_CHAIN_ID`];
  const entry = key === undefined || !Object.hasOwn(map, key) ? undefined : map[key];
  if (!hasRequiredContracts(entry) || entry.status !== 'active' || String(entry.chainId) !== chainId ||
      entry.mode !== (role === 'PRIMARY' ? 'rpc' : 'tron')) {
    throw new Error(`ATTACHED_HUB_${role}_BINDING_MISMATCH`);
  }
  return entry;
};

/** Ids the pinned record lists for this chain; undefined when no real chain is attached. */
export const attachedTokenIds = (chainId: number | null | undefined): number[] | undefined => {
  if (process.env['XLN_JURISDICTIONS_SHA256'] === undefined) return undefined;
  const map = loadJurisdictions().jurisdictions;
  const listed = [attachedJurisdiction(map, 'PRIMARY'), attachedJurisdiction(map, 'NATIVE')]
    .find(entry => entry?.chainId === chainId)?.listedTokenIds;
  if (!listed?.length) throw new Error(`ATTACHED_TOKEN_LIST_MISSING:${String(chainId)}`);
  return [...listed];
};

/** Assets that hubs and the market maker use on one chain. The catalog speaks only for local chains. */
export const jurisdictionTokenIds = (jurisdiction: { name?: string | null; chainId?: number | null }): number[] =>
  attachedTokenIds(jurisdiction.chainId) ?? getTokenIdsForJurisdiction(jurisdiction);

export const resolveMeshJurisdictionConfig = (
  rpcUrlOverride: string,
): ResolvedMeshJurisdictionConfig => {
  const data = loadJurisdictions();
  const map = data.jurisdictions ?? {};
  const requestedRpc = String(rpcUrlOverride || '').trim();
  const attached = attachedJurisdiction(map, 'PRIMARY');
  if (attached) {
    if (requestedRpc !== attached.rpc) throw new Error('ATTACHED_HUB_PRIMARY_RPC_MISMATCH');
    return attached;
  }
  const entries: ResolvedMeshJurisdictionConfig[] = [];
  for (const entry of Object.values(map)) {
    if (hasRequiredContracts(entry)) entries.push(entry);
  }
  if (entries.length === 0) throw new Error('JURISDICTION_NOT_FOUND');
  const exactMatch = entries.find((entry) => sameMeshRpc(entry.rpc, requestedRpc));
  if (requestedRpc && !exactMatch) throw new Error(`MESH_RPC_OVERRIDE_UNMAPPED:${requestedRpc}`);
  const selected = exactMatch ?? entries.find(isPrimaryJurisdiction) ?? entries[0];
  if (!selected) {
    throw new Error('JURISDICTION_NOT_FOUND');
  }
  return {
    ...selected,
    rpc: rpcUrlOverride || selected.rpc,
  };
};

export const requireJurisdictionBlockTimeMs = (
  jurisdiction: { name: string; blockTimeMs?: number | undefined },
): number => {
  const value = Number(jurisdiction.blockTimeMs);
  if (Number.isFinite(value) && value > 0) return Math.floor(value);
  throw new Error(`JURISDICTION_BLOCK_TIME_MISSING:${jurisdiction.name}`);
};

const isSecondaryJurisdictionConfig = (
  key: string,
  jurisdiction: Pick<MeshJurisdictionConfig, 'name' | 'rpc'>,
  primaryRpc: string,
): boolean => {
  const normalizedKey = String(key || '').trim().toLowerCase();
  const normalizedName = String(jurisdiction.name || '').trim().toLowerCase();
  const normalizedRpc = String(jurisdiction.rpc || '').trim();
  if (primaryRpc && normalizedRpc === primaryRpc) return false;
  const localPrimary = isLoopbackUrl(primaryRpc) || String(primaryRpc || '').trim().startsWith('/');
  const localCandidate = isLoopbackUrl(normalizedRpc) || normalizedRpc.startsWith('/');
  if (localPrimary && !localCandidate) return false;
  return normalizedKey === 'tron' || normalizedKey === 'rpc2' || normalizedName.includes('tron') || normalizedRpc.includes('/rpc2');
};

export const formatJurisdictionDisplayName = (name: string): string =>
  String(name || '')
    .replace(/\s*\((?:local|shared)\s+anvil\)\s*$/i, '')
    .trim();

export const resolveSecondaryJurisdictions = (
  primaryRpc: string,
): ResolvedMeshJurisdictionConfig[] => {
  const primaryOnly = String(process.env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] || '').trim();
  if (primaryOnly && primaryOnly !== '0' && primaryOnly !== '1') {
    throw new Error(`XLN_MESH_PRIMARY_JURISDICTION_ONLY_INVALID:${primaryOnly}`);
  }
  if (primaryOnly === '1') {
    if (process.env['XLN_JURISDICTIONS_SHA256'] !== undefined) throw new Error('ATTACHED_HUB_PRIMARY_ONLY_FORBIDDEN');
    return [];
  }
  resetMeshJurisdictionsCache();
  const data = loadJurisdictions();
  const attached = attachedJurisdiction(data.jurisdictions, 'NATIVE');
  if (attached) return [attached];
  const entries: ResolvedMeshJurisdictionConfig[] = [];
  for (const [key, jurisdiction] of Object.entries(data.jurisdictions ?? {})) {
    if (!isSecondaryJurisdictionConfig(key, jurisdiction, primaryRpc)) continue;
    if (!hasRequiredContracts(jurisdiction)) throw new TypeError(`MESH_JURISDICTION_INCOMPLETE:${key}`);
    entries.push(jurisdiction);
  }
  return entries;
};

export const resolveMeshJurisdictionRpcBindings = (
  primaryRpc: string,
  resolveRpcUrl: (rpcUrl: string) => string,
): Array<{ jurisdictionRef: string; rpcUrl: string }> => {
  const primary = resolveMeshJurisdictionConfig(primaryRpc);
  return [primary, ...resolveSecondaryJurisdictions(primary.rpc)].map((jurisdiction) => {
    const jurisdictionRef = getJurisdictionIdentityRef(jurisdiction);
    const rpcUrl = resolveRpcUrl(jurisdiction.rpc).trim();
    if (!jurisdictionRef || !rpcUrl) throw new Error('MESH_JURISDICTION_RPC_BINDING_INVALID');
    return { jurisdictionRef, rpcUrl };
  });
};
