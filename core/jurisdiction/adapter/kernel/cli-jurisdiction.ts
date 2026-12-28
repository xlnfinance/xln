import { isUsableContractAddress } from '../../machine/contract-address';
import { catalogStatus, XLNC_MAINNET_CHAIN_ID } from '../chain-ids';
import { loadJurisdictions } from './jurisdiction-loader';
import { normalizeLoopbackUrl } from '../../../support/net/loopback-url';
import { requireBoundaryRecord } from '../../../protocol/boundary-validation';

type RawJurisdictionEntry = Record<string, unknown> & {
  name?: unknown;
  chainId?: unknown;
  rpc?: unknown;
  primary?: unknown;
  status?: unknown;
  contracts?: Record<string, unknown>;
};

type CliJurisdictionContracts = {
  account: string;
  depository: string;
  entityRegistry: string;
  clauseEvaluator: string;
};

export type CliJurisdiction = {
  key: string;
  name: string;
  chainId: number;
  rpcUrl: string;
  contracts: CliJurisdictionContracts;
};

export type CliJurisdictionSelectionOptions = {
  rpcUrl: string;
  jurisdictionKey?: string | undefined;
};

const isActive = (entry: RawJurisdictionEntry): boolean =>
  catalogStatus(entry.chainId, entry.status) === 'active';

const hasRequiredContracts = (entry: RawJurisdictionEntry): boolean =>
  isUsableContractAddress(entry.contracts?.['depository']) &&
  isUsableContractAddress(entry.contracts?.['entityRegistry']);

const sameRpc = (left: unknown, right: unknown): boolean => {
  const leftRaw = String(left || '').trim();
  const rightRaw = String(right || '').trim();
  if (!leftRaw || !rightRaw) return false;
  if (leftRaw === rightRaw) return true;
  if (normalizeLoopbackUrl(leftRaw) === normalizeLoopbackUrl(rightRaw)) return true;
  try {
    const leftUrl = leftRaw.startsWith('/') ? null : new URL(leftRaw);
    const rightUrl = rightRaw.startsWith('/') ? null : new URL(rightRaw);
    if (leftRaw.startsWith('/') && rightUrl) return rightUrl.pathname === leftRaw;
    if (rightRaw.startsWith('/') && leftUrl) return leftUrl.pathname === rightRaw;
  } catch {
    return false;
  }
  return false;
};

const resolveRpcUrl = (entryRpc: unknown, defaultRpcUrl: string): string => {
  const raw = String(entryRpc || '').trim();
  if (!raw) return defaultRpcUrl;
  if (raw.startsWith('/')) return new URL(raw, defaultRpcUrl).toString();
  return raw;
};

const optionalContractAddress = (value: unknown): string =>
  isUsableContractAddress(value) ? value : '';

const toCliJurisdiction = (
  key: string,
  entry: RawJurisdictionEntry,
  defaultRpcUrl: string,
): CliJurisdiction => {
  const depository = optionalContractAddress(entry.contracts?.['depository']);
  const entityRegistry = optionalContractAddress(entry.contracts?.['entityRegistry']);
  if (!hasRequiredContracts(entry) || !depository || !entityRegistry) {
    throw new Error(`CLI_JURISDICTION_CONTRACTS_INCOMPLETE:${key}`);
  }
  const chainId = Number(entry.chainId ?? 31337);
  if (!Number.isFinite(chainId) || chainId <= 0) {
    throw new Error(`CLI_JURISDICTION_CHAIN_ID_INVALID:${key}`);
  }
  return {
    key,
    name: String(entry.name || key).trim() || key,
    chainId: Math.floor(chainId),
    rpcUrl: resolveRpcUrl(entry.rpc, defaultRpcUrl),
    contracts: {
      account: optionalContractAddress(entry.contracts?.['account']),
      depository,
      entityRegistry,
      clauseEvaluator: optionalContractAddress(entry.contracts?.['clauseEvaluator']),
    },
  };
};

export const selectCliJurisdiction = (
  payload: unknown,
  options: CliJurisdictionSelectionOptions,
): CliJurisdiction => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('CLI_JURISDICTIONS_PAYLOAD_INVALID');
  }
  const root = requireBoundaryRecord(payload, 'CLI_JURISDICTIONS_PAYLOAD_INVALID');
  const jurisdictionsRaw = root['jurisdictions'];
  if (!jurisdictionsRaw || typeof jurisdictionsRaw !== 'object' || Array.isArray(jurisdictionsRaw)) {
    throw new Error('CLI_JURISDICTIONS_PAYLOAD_INVALID');
  }
  const jurisdictions: Record<string, RawJurisdictionEntry> = Object.fromEntries(
    Object.entries(jurisdictionsRaw).map(([key, entry]) => [
      key,
      requireBoundaryRecord(entry, `CLI_JURISDICTION_ENTRY_INVALID:${key}`),
    ]),
  );
  const allEntries = Object.entries(jurisdictions)
    .filter(([, entry]) => entry.chainId !== XLNC_MAINNET_CHAIN_ID || isActive(entry));

  const requestedKey = String(options.jurisdictionKey || '').trim().toLowerCase();
  if (requestedKey) {
    const requested = allEntries.find(([key]) => key.toLowerCase() === requestedKey);
    if (!requested) throw new Error(`CLI_JURISDICTION_NOT_FOUND:${requestedKey}`);
    return toCliJurisdiction(requested[0], requested[1], options.rpcUrl);
  }

  const entries = allEntries.filter(([, entry]) => hasRequiredContracts(entry));
  if (entries.length === 0) throw new Error('CLI_JURISDICTIONS_EMPTY');
  const match =
    entries.find(([, entry]) => sameRpc(entry.rpc, options.rpcUrl))
    ?? entries.find(([, entry]) => isActive(entry) && entry.primary === true)
    ?? entries.find(([, entry]) => isActive(entry))
    ?? entries[0];

  if (!match) throw new Error('CLI_JURISDICTION_NOT_FOUND');
  return toCliJurisdiction(match[0], match[1], options.rpcUrl);
};

const fetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`CLI_JURISDICTIONS_HTTP_${response.status}`);
  return await response.json();
};

export const loadCliJurisdiction = async (options: {
  rpcUrl: string;
  remote: boolean;
  jurisdictionKey?: string | undefined;
  jurisdictionsUrl?: string | undefined;
}): Promise<CliJurisdiction> => {
  const payload = options.jurisdictionsUrl
    ? await fetchJson(options.jurisdictionsUrl)
    : options.remote
      ? await fetchJson(new URL('/api/jurisdictions', options.rpcUrl).toString())
      : loadJurisdictions();
  return selectCliJurisdiction(payload, options);
};
