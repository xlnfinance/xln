import type { Signer, ethers } from 'ethers';
import { readBooleanEnv, readPositiveIntegerEnv } from '../../../../config/environment';
import { MAX_RPC_BATCH_CALLS } from '../../rpc-utils';
import type { JAdapterConfig } from '../../types';
import { watcherPollWindowLimit } from '../../watcher/observe/watcher-poll-policy';
import { createRpcChainIo } from '../rpc-chain-io';
import type { RpcContractStack } from '../rpc-contract-stack';
import { createRpcBlockRangeReader, createRpcReceiptBatch } from './rpc-watcher-block-range';
import type { RpcReceiptBatch } from '../../receipt/reader';
import { readAuthenticatedReceiptRange } from '../../receipt-root';
import { prepareAuthenticatedWatcherIngress } from '../../rpc-public';
import type { RpcWatcherReadScope, RpcWatcherServices } from './rpc-watcher-types';

type WatchProfile = {
  pollWindowLimit?: number;
  headerBatchCalls?: number;
  blockRange?: boolean;
  gatewayReceipts?: number | 'individual';
};

export const readRpcWatcherProfile = (config: JAdapterConfig): WatchProfile => {
  if (config.mode !== 'rpc') return {};
  const pollLimitName = 'XLN_J_WATCHER_RPC_MAX_BLOCKS_PER_POLL';
  const configuredLimit = process.env[`${pollLimitName}_${config.chainId}`] ?? process.env[pollLimitName];
  const batchLimitName = 'XLN_J_WATCHER_RPC_HEADER_BATCH_CALLS';
  const headerBatchCalls = process.env[batchLimitName] === undefined
    ? undefined : readPositiveIntegerEnv(batchLimitName, MAX_RPC_BATCH_CALLS);
  if (headerBatchCalls !== undefined && headerBatchCalls > MAX_RPC_BATCH_CALLS)
    throw new Error('RPC_BATCH_CALL_LIMIT_INVALID');
  const gateway = readBooleanEnv(`XLN_J_WATCHER_RPC_RECEIPT_GATEWAY_${config.chainId}`, false);
  const receiptSizeName = `XLN_J_WATCHER_RPC_RECEIPT_BATCH_CALLS_${config.chainId}`;
  const receiptBatchCalls = process.env[receiptSizeName] === undefined
    ? undefined : readPositiveIntegerEnv(receiptSizeName, MAX_RPC_BATCH_CALLS);
  if (receiptBatchCalls !== undefined && receiptBatchCalls > MAX_RPC_BATCH_CALLS)
    throw new Error('RPC_RECEIPT_BATCH_CALL_LIMIT_INVALID');
  if (receiptBatchCalls !== undefined && !gateway) throw new Error('RPC_RECEIPT_BATCH_REQUIRES_GATEWAY');
  return {
    ...(configuredLimit === undefined ? {} : { pollWindowLimit: watcherPollWindowLimit(config.mode, configuredLimit) }),
    ...(headerBatchCalls === undefined ? {} : { headerBatchCalls }),
    ...(gateway ? { gatewayReceipts: receiptBatchCalls ?? 'individual' } : {}),
    blockRange: readBooleanEnv(`XLN_J_WATCHER_RPC_BLOCK_RANGE_${config.chainId}`, false),
  };
};

export const openRpcWatcherReadScope = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  stack: RpcContractStack,
  profile: WatchProfile,
  signal: AbortSignal,
  isTransientRpcUnavailable: (error: unknown) => boolean,
): RpcWatcherReadScope => {
  const { blockRange, gatewayReceipts, ...window } = profile;
  const chainIo = createRpcChainIo(config, provider, signer, window.headerBatchCalls, signal);
  return {
    close: () => provider.destroy(),
    services: {
      provider,
      mode: config.mode,
      chainId: config.chainId,
      ...(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {}),
      ...(config.watchPollMs === undefined ? {} : { watchPollMs: config.watchPollMs }),
      ...window,
      ...(blockRange ? { readReceiptBlockRange: createRpcBlockRangeReader(config.rpcUrl ?? '', signal) } : {}),
      ...(gatewayReceipts === undefined
        ? {}
        : {
            receiptBatch: createRpcReceiptBatch(
              config.rpcUrl ?? '',
              gatewayReceipts,
              signal,
              provider._getConnection().timeout,
            ),
          }),
      get depositoryAddress() {
        return stack.addresses.depository;
      },
      get entityProviderAddress() {
        return stack.addresses.entityProvider;
      },
      getDepository: () => stack.depository.connect(provider),
      getEntityProvider: () => stack.entityProvider.connect(provider),
      getLiveDepositoryAddress: stack.getDepositoryAddress,
      getLiveEntityProviderAddress: stack.getEntityProviderAddress,
      assertStackBindingVerified: () => {
        if (!stack.bindingVerified) throw new Error(`J_STACK_BINDING_UNVERIFIED:rpc:chainId=${config.chainId}`);
      },
      readCurrentBlockNumber: chainIo.readCurrentBlockNumber,
      readSafeBlockNumber: chainIo.readSafeBlockNumber,
      readBlockHeaders: chainIo.readBlockHeaders,
      sendAuthenticatedBatch: chainIo.sendAuthenticatedBatch,
      resolveFinalityDepth: chainIo.resolveFinalityDepth,
      isTransientRpcUnavailable,
    },
  };
};

type PollRead = {
  services: Pick<
    RpcWatcherServices,
    | 'provider'
    | 'mode'
    | 'chainId'
    | 'rpcUrl'
    | 'headerBatchCalls'
    | 'readReceiptBlockRange'
    | 'receiptBatch'
    | 'sendAuthenticatedBatch'
  >;
  fromBlock: number;
  toBlock: number;
  expectedParentHash?: string;
  expectedParentFinalized: boolean;
  nativeSolidifiedThroughHeight?: number;
  isCancelled(): boolean;
  isPaused(): boolean;
};

const requireNativeRpcUrl = (services: PollRead['services']): string => {
  if (!services.rpcUrl) throw new Error('J_AUTHORITY_NATIVE_RPC_SOURCE_MISSING');
  return services.rpcUrl;
};

const requireNativeSolidifiedHeight = (request: PollRead): number => {
  const height = request.nativeSolidifiedThroughHeight;
  if (height === undefined || height < request.toBlock) throw new Error('J_AUTHORITY_NATIVE_UNSOLIDIFIED_RANGE');
  return height;
};

const readPollRange = (request: PollRead, addresses: string[], receiptBatch?: RpcReceiptBatch) =>
  readAuthenticatedReceiptRange(
    (method, params) => request.services.provider.send(method, params),
    request.fromBlock,
    request.toBlock,
    addresses,
    {
      ...(request.services.headerBatchCalls === undefined
        ? {}
        : { headerBatchCalls: request.services.headerBatchCalls }),
      ...(request.services.readReceiptBlockRange ? { readBlockRange: request.services.readReceiptBlockRange } : {}),
      ...(receiptBatch ? { receiptBatch } : {}),
      commitment: request.services.mode === 'tron' ? 'tron-complete-receipts' : 'ethereum-trie',
      ...(request.services.mode === 'tron'
        ? {
            nativeRpc: {
              chainId: request.services.chainId,
              rpcUrl: requireNativeRpcUrl(request.services),
              solidifiedThroughHeight: requireNativeSolidifiedHeight(request),
            },
          }
        : {}),
    },
    request.services.sendAuthenticatedBatch,
  );

export const readPollIngress = async (request: PollRead, addresses: string[]) => {
  const scope = request.services.receiptBatch?.openRange?.();
  let verified = false;
  try {
    const range = await readPollRange(request, addresses, scope?.batch ?? request.services.receiptBatch);
    if (request.isCancelled()) return null;
    const ingress = prepareAuthenticatedWatcherIngress(
      range,
      request.expectedParentHash
        ? {
            height: request.fromBlock - 1,
            hash: request.expectedParentHash,
            finalized: request.expectedParentFinalized,
          }
        : undefined,
    );
    verified = true;
    return ingress;
  } finally {
    if (scope) await scope.settle(verified && !request.isCancelled() && !request.isPaused());
  }
};
