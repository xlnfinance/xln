import { toQuantity } from 'ethers';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { isRecord } from '../../../support/boundary-guards';
import { safeParse, safeStringify } from '../../../protocol/serialization';
import { XLNC_MAINNET_CHAIN_ID } from '../chain-ids';
import type { JAdapterConfig } from '../types';
import { readVerifiedManifest, type DailyEntry, type DailyManifest, type Deployment } from './jurisdiction-root';
import { XLNC_PUBLIC_RPC, XLNC_OBSERVER_RPC } from './xlnc-rpc';

const SITE_ROOT = 'https://xln.finance/.well-known/xln/jurisdictions.json';

export function requireXlncResponse(response: Response, service: 'ROOT' | 'RPC') {
  if (!response.ok) throw new RpcTransportUnavailableError('XLNC_' + service + '_UNAVAILABLE');
}

/** The site or local clock can catch up. A malformed manifest or mismatched root must still fail verification. */
export function readNetworkRoot(text: string, nowMs: number): DailyManifest {
  try {
    return readVerifiedManifest(text, nowMs);
  } catch (error) {
    if (error instanceof Error && (error.message === 'XLNC_DAILY_FUTURE' || error.message === 'XLNC_DAILY_STALE')) {
      throw new RpcTransportUnavailableError(error.message, { cause: error });
    }
    throw error;
  }
}

// Restrict retry classification to I/O. Keep parsing and chain checks outside the transport boundary.
async function fetchText(url: string, options: RequestInit, service: 'ROOT' | 'RPC'): Promise<string> {
  try {
    const response = await fetch(url, options);
    requireXlncResponse(response, service);
    return await response.text();
  } catch (error) {
    if (error instanceof RpcTransportUnavailableError) throw error;
    throw new RpcTransportUnavailableError('XLNC_' + service + '_UNAVAILABLE', { cause: error });
  }
}

export async function downloadDailyRoot(signal?: AbortSignal): Promise<DailyManifest> {
  const timeout = AbortSignal.timeout(15_000);
  const text = await fetchText(SITE_ROOT, {
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }, 'ROOT');
  return readNetworkRoot(text, Date.now());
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
  const text = await fetchText(endpoint, {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  }, 'RPC');
  const value: unknown = safeParse(text);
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
  assertXlncCheckpoint(entry, genesis, checkpoint);
  return entry;
}

/** A running observer may have slept through publication. A conflicting block is never a sync delay. */
export function assertXlncCheckpoint(
  entry: Pick<DailyEntry, 'number' | 'hash' | 'stateRoot' | 'genesisHash'>,
  genesis: unknown,
  checkpoint: unknown,
): void {
  if (!isRecord(genesis) || genesis['number'] !== '0x0' || genesis['hash'] !== entry.genesisHash)
    throw new Error('XLNC_CHECKPOINT_MISMATCH');
  if (checkpoint === null) throw new RpcTransportUnavailableError('XLNC_CHECKPOINT_UNAVAILABLE');
  if (!isRecord(checkpoint) || checkpoint['hash'] !== entry.hash || checkpoint['stateRoot'] !== entry.stateRoot ||
      checkpoint['number'] !== toQuantity(entry.number)) throw new Error('XLNC_CHECKPOINT_MISMATCH');
}
