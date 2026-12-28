import { ethers } from 'ethers';
import type { TronWeb } from 'tronweb';
import { errorMessage, record } from '../../../support/boundary-guards';
import { isRpcTransportUnavailable, RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import type { JAdapterConfig } from '../types';
import {
  decodeSignedTronTransaction,
  tronTaposFromNativeHeader,
  type NativeTronHeader,
  type TronExpiryEvidence,
} from '../../../protocol/wire/tron-transaction';

export type { TronExpiryEvidence };
export const parseNativeTronHeader = (value: unknown): NativeTronHeader => {
  const block = record(value, 'TRON_AUTHORITY_RECORD_INVALID');
  const header = record(
    record(block['block_header'], 'TRON_AUTHORITY_RECORD_INVALID')['raw_data'],
    'TRON_AUTHORITY_RECORD_INVALID',
  );
  const blockNumber = header['number'];
  const timestamp = header['timestamp'];
  const hash = block['blockID'];
  if (typeof blockNumber !== 'number' || !Number.isSafeInteger(blockNumber) || blockNumber < 1
    || typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp <= 0
    || typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)
    || BigInt(`0x${hash.slice(0, 16)}`) !== BigInt(blockNumber)) throw new Error('TRON_AUTHORITY_HEADER_INVALID');
  return { blockNumber, blockHash: `0x${hash.toLowerCase()}`, timestamp };
};
export const assertTronRpcHeaderBinding = (native: NativeTronHeader, value: unknown): void => {
  const rpc = record(value, 'TRON_AUTHORITY_RECORD_INVALID');
  if (rpc['hash'] !== native.blockHash || BigInt(String(rpc['number'])) !== BigInt(native.blockNumber)
    || BigInt(String(rpc['timestamp'])) !== BigInt(Math.floor(native.timestamp / 1000))) {
    throw new Error('TRON_NATIVE_RPC_HEADER_MISMATCH');
  }
};
/**
 * A TRON node that is down, limits its callers or contradicts itself says nothing about our transaction, so the caller
 * asks again later. Any other error here would give up a sealed batch for good, and a dispute has only one day.
 */
export const askTronNode = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    if (isRpcTransportUnavailable(error)) throw error;
    throw new RpcTransportUnavailableError(errorMessage(error), { cause: error });
  }
};
const bindRpc = async (provider: ethers.JsonRpcProvider, header: NativeTronHeader): Promise<void> => {
  assertTronRpcHeaderBinding(header, await provider.send('eth_getBlockByNumber', [ethers.toQuantity(header.blockNumber), false]));
};
export const createNativeTronClient = async (config: JAdapterConfig): Promise<TronWeb> => {
  if (config.mode !== 'tron') throw new Error('TRON_NATIVE_POLICY_REQUIRED');
  const { TronWeb } = await import('tronweb');
  const fullHost = String(config.tronFullHost || config.rpcUrl).replace(/\/jsonrpc\/?$/i, '').replace(/\/$/, '');
  const apiKey = config.tronApiKey || (typeof process !== 'undefined' ? (process.env['TRONGRID_API_KEY'] || process.env['TRON_PRO_API_KEY']) : undefined);
  return new TronWeb({ fullHost, ...(config.tronSolidityHost ? { solidityNode: config.tronSolidityHost } : {}),
    ...(apiKey ? { headers: { 'TRON-PRO-API-KEY': apiKey } } : {}) });
};

/** SUN per unit of Energy and per byte of Bandwidth, as set by the network. */
export type TronPrices = Readonly<{ energy: number; bandwidth: number }>;

export const parseTronPrices = (
  parameters: readonly { key: string; value?: number | string }[],
  requireBandwidth = false,
): TronPrices => {
  const raw = parameters.find(parameter => parameter.key === 'getTransactionFee')?.value;
  if (requireBandwidth && (raw == null || (typeof raw === 'string' && raw.trim() === ''))) {
    throw new Error('TRON_BANDWIDTH_FEE_UNAVAILABLE');
  }
  const price = (key: string): number => Number(parameters.find(parameter => parameter.key === key)?.value ?? 0);
  const energy = price('getEnergyFee');
  const bandwidth = Number(raw ?? 0);
  if (!Number.isSafeInteger(energy) || energy <= 0) throw new Error(`TRON_ENERGY_FEE_INVALID:${String(energy)}`);
  if (!Number.isSafeInteger(bandwidth) || bandwidth < 0) {
    throw new Error(`TRON_BANDWIDTH_FEE_INVALID:${String(bandwidth)}`);
  }
  return { energy, bandwidth };
};

export const readTronPrices = (client: TronWeb, requireBandwidth = false): Promise<TronPrices> =>
  askTronNode(async () => parseTronPrices(await client.trx.getChainParameters(), requireBandwidth));

/** Bind the native TAPOS source to the already chain-verified configured JSON RPC. */
export const readBoundTronBlockHeader = (client: TronWeb, provider: ethers.JsonRpcProvider) => askTronNode(async () => {
  const header = parseNativeTronHeader(await client.trx.getCurrentBlock());
  await bindRpc(provider, header);
  return tronTaposFromNativeHeader(header);
});

/** Check the SolidityNode's finalized header against the FullNode and JSON-RPC at the same height. */
export const readBoundTronSolidHeader = (
  client: Pick<TronWeb, 'solidityNode' | 'fullNode'>, provider: ethers.JsonRpcProvider,
): Promise<NativeTronHeader> => askTronNode(async () => {
  const header = parseNativeTronHeader(await client.solidityNode.request('walletsolidity/getnowblock', {}, 'post'));
  const full = parseNativeTronHeader(await client.fullNode.request('wallet/getblockbynum', { num: header.blockNumber }, 'post'));
  if (full.blockHash !== header.blockHash || full.timestamp !== header.timestamp) throw new Error('TRON_SOLID_FULL_HEADER_MISMATCH');
  await bindRpc(provider, header);
  return header;
});

/** Explicit RPC attestation, not a cryptographic proof of historical absence.
 * A finalized timestamp beyond expiry prevents future execution of the old wire. */
export const readTronExpiryEvidence = async (
  client: TronWeb, provider: ethers.JsonRpcProvider, raw: string,
): Promise<TronExpiryEvidence | null> => {
  const transaction = decodeSignedTronTransaction(raw);
  return askTronNode(() => readExpiry(client, provider, transaction));
};

const readExpiry = async (
  client: TronWeb, provider: ethers.JsonRpcProvider, transaction: ReturnType<typeof decodeSignedTronTransaction>,
): Promise<TronExpiryEvidence | null> => {
  const header = await readBoundTronSolidHeader(client, provider);
  if (BigInt(header.timestamp) <= transaction.expiration) return null;
  const value = transaction.hash.slice(2);
  const [nativeReceipt, solidReceipt, rpcReceipt] = await Promise.all([
    client.fullNode.request('wallet/gettransactioninfobyid', { value }, 'post'),
    client.solidityNode.request('walletsolidity/gettransactioninfobyid', { value }, 'post'),
    provider.getTransactionReceipt(transaction.hash),
  ]);
  const native = record(nativeReceipt, 'TRON_AUTHORITY_RECORD_INVALID');
  const solid = record(solidReceipt, 'TRON_AUTHORITY_RECORD_INVALID');
  const exists = Object.keys(native).length > 0;
  if (exists !== (rpcReceipt !== null) || (Object.keys(solid).length > 0 && !exists)) {
    throw new Error('TRON_RECEIPT_INDEX_INCONSISTENT');
  }
  if (exists) {
    if (native['id'] !== value || rpcReceipt?.hash !== transaction.hash
      || (Object.keys(solid).length > 0 && solid['id'] !== value)) throw new Error('TRON_RECEIPT_ID_MISMATCH');
    const includedAt = native['blockNumber'];
    if (typeof includedAt !== 'number' || !Number.isSafeInteger(includedAt) || includedAt < 1
      || rpcReceipt.blockNumber !== includedAt
      || (includedAt <= header.blockNumber && Object.keys(solid).length === 0)) {
      throw new Error('TRON_RECEIPT_INDEX_INCONSISTENT');
    }
    return null;
  }
  return { ...header, oldTransactionHash: transaction.hash };
};
