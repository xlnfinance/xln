import { toQuantity } from 'ethers';
import { isRecord } from '../../../support/boundary-guards';
import { safeStringify } from '../../../protocol/serialization';
import { XLNC_MAINNET_CHAIN_ID } from '../chain-ids';
import type { JAdapterConfig } from '../types';
import { readVerifiedManifest, type DailyManifest, type Deployment } from './jurisdiction-root';

import { XLNC_PUBLIC_RPC, XLNC_OBSERVER_RPC } from './xlnc-rpc';

const SITE_ROOT = 'https://xln.finance/.well-known/xln/jurisdictions.json';


export async function downloadDailyRoot(signal?: AbortSignal): Promise<DailyManifest> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(SITE_ROOT, {
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error('XLNC_ROOT_UNAVAILABLE');
  return readVerifiedManifest(await response.text(), Date.now());
}

export function xlncEntry(manifest: DailyManifest, deployment: Deployment) {
  const entry = manifest.entries.find(row => row.chainId === XLNC_MAINNET_CHAIN_ID &&
    row.depository === deployment.depository.toLowerCase());
  if (deployment.chainId !== XLNC_MAINNET_CHAIN_ID || entry?.finality !== 'qbft' ||
      entry.entityRegistry !== deployment.entityRegistry.toLowerCase() ||
      entry.entityRegistryDeploymentBlock !== deployment.entityRegistryDeploymentBlock) {
    throw new Error('XLNC_DEPLOYMENT_NOT_IN_ROOT');
  }
  return entry;
}

/** Only these read calls are needed to compare the installed stack with the site's daily observation. */
export async function xlncRpc(
  url: string,
  method: 'eth_chainId' | 'eth_getBlockByNumber' | 'eth_getBlockReceipts',
  params: readonly unknown[],
): Promise<unknown> {
  const endpoint = url.replace(/\/$/, '');
  if (endpoint !== XLNC_PUBLIC_RPC && endpoint !== XLNC_OBSERVER_RPC) throw new Error('XLNC_UNKNOWN_RPC');
  const response = await fetch(endpoint, {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error('XLNC_RPC_UNAVAILABLE');
  const value: unknown = await response.json();
  if (!isRecord(value) || value['jsonrpc'] !== '2.0' || value['id'] !== 1 ||
      !('result' in value) || 'error' in value) throw new Error('XLNC_RPC_INVALID');
  return value['result'];
}

/** Startup evidence only. Live headers, receipts and the payment fence are still checked independently. */
export async function assertXlncManifest(config: JAdapterConfig) {
  const rpc = config.rpcUrl;
  const contracts = config.fromReplica?.contracts;
  const height = config.fromReplica?.entityRegistryDeploymentBlock;
  if (!rpc || config.chainId !== XLNC_MAINNET_CHAIN_ID || !contracts?.depository ||
      !contracts.entityRegistry || !height) throw new Error('XLNC_DEPLOYMENT_REQUIRED');
  if (await xlncRpc(rpc, 'eth_chainId', []) !== toQuantity(XLNC_MAINNET_CHAIN_ID)) throw new Error('XLNC_WRONG_CHAIN');
  const entry = xlncEntry(await downloadDailyRoot(), {
    chainId: config.chainId, depository: contracts.depository, entityRegistry: contracts.entityRegistry,
    entityRegistryDeploymentBlock: Number(height),
  });
  const [genesis, checkpoint] = await Promise.all([
    xlncRpc(rpc, 'eth_getBlockByNumber', ['0x0', false]),
    xlncRpc(rpc, 'eth_getBlockByNumber', [toQuantity(entry.number), false]),
  ]);
  if (!isRecord(genesis) || genesis['number'] !== '0x0' || genesis['hash'] !== entry.genesisHash ||
      !isRecord(checkpoint) || checkpoint['hash'] !== entry.hash || checkpoint['stateRoot'] !== entry.stateRoot ||
      checkpoint['number'] !== toQuantity(entry.number)) throw new Error('XLNC_CHECKPOINT_MISMATCH');
  return entry;
}
