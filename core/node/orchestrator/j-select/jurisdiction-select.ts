import { rpcSlotOf, type RpcUrls } from '../../network/rpc-slots';
import type { JurisdictionTransport } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';

export type HubJurisdictionEntry = Record<string, unknown> & JurisdictionTransport & {
  name?: string;
  chainId?: number;
  entityRegistryDeploymentBlock?: number;
  rpc?: unknown;
  contracts?: Record<string, unknown> & {
    depository?: string;
    entityRegistry?: string;
  };
};

type HubJurisdictionsPayload = Record<string, unknown> & {
  jurisdictions?: Record<string, HubJurisdictionEntry>;
};

export type PrimaryHubJurisdiction = {
  key: string;
  name: string;
  chainId?: number;
  depositoryAddress?: string;
  entityRegistryAddress?: string;
};

/** The first network is the home of every hub; an entry with a later place is one more network. */
const isSecondary = (rpcUrls: RpcUrls, jurisdiction: HubJurisdictionEntry): boolean =>
  (rpcSlotOf(jurisdiction.rpc, rpcUrls) ?? 1) > 1;

const isPendingJurisdiction = (jurisdiction: HubJurisdictionEntry): boolean =>
  String(jurisdiction['status'] || '').trim().toLowerCase() === 'pending';

const toPrimaryHubJurisdiction = (
  key: string,
  jurisdiction: HubJurisdictionEntry,
): PrimaryHubJurisdiction | null => {
  const normalizedKey = String(key || '').trim();
  if (!normalizedKey) return null;
  const name = String(jurisdiction.name || normalizedKey).trim();
  return {
    key: normalizedKey,
    name,
    ...(jurisdiction.chainId !== undefined ? { chainId: jurisdiction.chainId } : {}),
    ...(jurisdiction.contracts?.depository ? { depositoryAddress: jurisdiction.contracts.depository } : {}),
    ...(jurisdiction.contracts?.entityRegistry ? { entityRegistryAddress: jurisdiction.contracts.entityRegistry } : {}),
  };
};

export const selectPrimaryHubJurisdiction = (
  payload: unknown,
  rpcUrls: RpcUrls = {},
): PrimaryHubJurisdiction | null => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const entries = Object.entries((payload as HubJurisdictionsPayload).jurisdictions ?? {});
  const localEntries = entries.filter(([, jurisdiction]) => !isSecondary(rpcUrls, jurisdiction));
  const activeLocalEntries = localEntries.filter(([, jurisdiction]) => !isPendingJurisdiction(jurisdiction));
  const match =
    activeLocalEntries.find(([, jurisdiction]) => jurisdiction['primary'] === true)
    ?? activeLocalEntries[0]
    ?? localEntries[0]
    ?? entries[0];
  if (!match) return null;
  return toPrimaryHubJurisdiction(match[0], match[1]);
};
