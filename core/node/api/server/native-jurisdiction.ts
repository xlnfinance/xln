import type { JurisdictionsData } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { isActiveJurisdictionStatus } from '../../../jurisdiction/adapter/kernel/config';
import { DEV_CHAIN_IDS, isTronChainId } from '../../../jurisdiction/adapter/chain-ids';
import type { JAdapterConfig } from '../../../jurisdiction/adapter/types';

/** Bind the server to the deployed stack without granting it a default signer. */
export function configuredNativeServerJurisdiction(data: JurisdictionsData, key: string) {
  const active = Object.entries(data.jurisdictions).filter(([, config]) => isActiveJurisdictionStatus(config.status, config.chainId));
  const candidates = key ? active.filter(([name]) => name === key)
    : active.some(([, config]) => config.primary) ? active.filter(([, config]) => config.primary) : active;
  if (candidates.length !== 1) throw new Error('SERVER_JURISDICTION_SELECTION_REQUIRED');
  const selected = candidates[0];
  if (!selected) throw new Error('SERVER_JURISDICTION_SELECTION_REQUIRED');
  const [name, config] = selected;
  if (!config.mode) throw new Error('JADAPTER_MODE_REQUIRED:set_USE_ANVIL_or_XLN_LOCAL_SIMULATION');
  if (DEV_CHAIN_IDS.has(config.chainId)) throw new Error('SERVER_DEV_CHAIN_REQUIRES_EXPLICIT_LOCAL_MODE');
  if (config.mode === 'rpc' && isTronChainId(config.chainId)) throw new Error('SERVER_TRON_TRANSPORT_REQUIRED');
  if (!config.entityRegistryDeploymentBlock) throw new Error('SERVER_JURISDICTION_DEPLOYMENT_BLOCK_REQUIRED');
  const adapterConfig: JAdapterConfig = {
    mode: config.mode, chainId: config.chainId, rpcUrl: config.rpc,
    ...(config.mode === 'tron' ? { tronFullHost: config.tronFullHost } : {}),
    ...(config.tronSolidityHost ? { tronSolidityHost: config.tronSolidityHost } : {}),
    watchOnly: true,
    fromReplica: { contracts: config.contracts, entityRegistryDeploymentBlock: config.entityRegistryDeploymentBlock },
  };
  return { ...config, key: name, rpcUrl: config.rpc, adapterConfig };
}

/**
 * A published stack is somebody else's chain, so the Entity of this node signs and pays there. Without this the public
 * development key had to pay, which holds nothing on the testnet: no transaction of a person's own node could land.
 * A stack on loopback keeps that key, see sponsorsWithPublicDevKey.
 */
export const serverRpcAdapterConfig = (
  chainId: number, rpcUrl: string, fromReplica: JAdapterConfig['fromReplica'],
): JAdapterConfig => ({ mode: 'rpc', chainId, rpcUrl, ...(fromReplica ? { fromReplica, watchOnly: true } : {}) });
