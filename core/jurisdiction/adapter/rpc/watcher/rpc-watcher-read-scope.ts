import type { JReplica } from '../../../../types/jurisdiction-runtime';
import type { ReceiptReadProfile } from '../../receipt-root';
import { watcherLogSources } from '../../receipt/log-quorum';
import { RpcTransportUnavailableError } from '../../kernel/failure';
import type { Signer, ethers } from 'ethers';
import { readBooleanEnv, readPositiveIntegerEnv } from '../../../../config/environment';
import { MAX_RPC_BATCH_CALLS } from '../../rpc-utils';
import type { JAdapterConfig } from '../../types';
import { watcherPollWindowLimit } from '../../watcher/observe/watcher-poll-policy';
import { createRpcChainIo } from '../rpc-chain-io';
import type { RpcContractStack } from '../rpc-contract-stack';
import { createRpcReceiptBatch } from './rpc-watcher-block-range';
import type { RpcReceiptBatch } from '../../receipt/reader';
import { readAuthenticatedReceiptRange } from '../../receipt-root';
import { prepareAuthenticatedWatcherIngress } from '../../rpc-public';
import type { RpcWatcherReadScope, RpcWatcherServices } from './rpc-watcher-types';

type WatchProfile = {
  pollWindowLimit?: number;
  headerBatchCalls?: number;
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
  inboxes: NonNullable<RpcWatcherServices['inboxes']>,
): RpcWatcherReadScope => {
  const { gatewayReceipts, ...window } = profile;
  // The mandatory canonical audit precedes resume. Pin its Gateway policy
  // across every header and index batch until this watcher is closed.
  let logSource: string | null | undefined;
  const chainIo = createRpcChainIo(config, provider, signer, window.headerBatchCalls, signal, headers => {
    const source = headers.get('x-xln-log-source');
    if (source === null ? gatewayReceipts !== undefined : !/^0x[0-9a-f]{64}$/.test(source))
      throw new RpcTransportUnavailableError('J_WATCHER_LOG_SOURCE_INVALID');
    if (logSource !== undefined && logSource !== source)
      throw new RpcTransportUnavailableError('J_WATCHER_LOG_SOURCE_CHANGED');
    logSource = source;
  });
  return {
    close: () => provider.destroy(),
    services: {
      inboxes,
      provider,
      mode: config.mode,
      chainId: config.chainId,
      get logSource() { return logSource ?? undefined; },
      ...(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {}),
      ...(config.watchPollMs === undefined ? {} : { watchPollMs: config.watchPollMs }),
      ...window,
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
  services: Pick<RpcWatcherServices, 'provider' | 'mode' | 'chainId' | 'rpcUrl' | 'headerBatchCalls' |
    'receiptBatch' | 'sendAuthenticatedBatch'>;
  fromBlock: number;
  toBlock: number;
  expectedParentHash?: string;
  expectedParentFinalized: boolean;
  nativeSolidifiedThroughHeight?: number;
  isCancelled(): boolean;
  isPaused(): boolean;
};

/** How the watcher proves one range. TRON has no receipt root, so its complete solidified receipts are read instead. */
export const receiptProfile = (
  services: PollRead['services'],
  watcherReplica: JReplica,
  toBlock: number,
  solidifiedThroughHeight: number | undefined,
  indexed: Omit<NonNullable<ReceiptReadProfile['indexedEvents']>, 'quorum'>,
): ReceiptReadProfile => {
  const { chainId, rpcUrl, mode } = services;
  if (mode !== 'tron') {
    return {
      chainId, commitment: 'ethereum-trie',
      ...(services.headerBatchCalls === undefined ? {} : { headerBatchCalls: services.headerBatchCalls }),
      indexedEvents: { ...indexed, ...watcherLogSources(watcherReplica, rpcUrl) },
    };
  }
  if (!rpcUrl) throw new Error('J_AUTHORITY_NATIVE_RPC_SOURCE_MISSING');
  if (solidifiedThroughHeight === undefined || solidifiedThroughHeight < toBlock) {
    throw new Error('J_AUTHORITY_NATIVE_UNSOLIDIFIED_RANGE');
  }
  return { chainId, commitment: 'tron-complete-receipts', nativeRpc: { chainId, rpcUrl, solidifiedThroughHeight } };
};

const readPollRange = (
  request: PollRead, addresses: string[], profile: ReceiptReadProfile, receiptBatch?: RpcReceiptBatch,
) =>
  readAuthenticatedReceiptRange(
    (method, params) => request.services.provider.send(method, params),
    request.fromBlock,
    request.toBlock,
    addresses,
    {
      ...profile,
      ...(receiptBatch ? { receiptBatch } : {}),
    },
    request.services.sendAuthenticatedBatch,
  );

export const readPollIngress = async (
  request: PollRead,
  addresses: string[],
  replica: JReplica,
  indexed: Omit<NonNullable<ReceiptReadProfile['indexedEvents']>, 'quorum'>,
) => {
  const profile = receiptProfile(request.services, replica, request.toBlock, request.nativeSolidifiedThroughHeight, indexed);
  const scope = request.services.receiptBatch?.openRange?.();
  let verified = false;
  try {
    const range = await readPollRange(request, addresses, profile, scope?.batch ?? request.services.receiptBatch);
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
