import { ethers, type Signer } from 'ethers';
import {
  Court__factory,
  ClauseEvaluator__factory,
  Depository__factory,
  EntityRegistry__factory,
} from '../../../../jurisdictions/typechain-types/index.ts';
import type { RpcContractStackState } from './rpc-contract-stack';
import { rpcLog } from '../rpc-public';
import { firstAddress } from '../rpc-utils';
import type { JAdapterAddresses, JAdapterConfig } from '../types';
import { assertDepositoryEntityRegistryBinding, assertDepositoryEntityRegistryBindingValues } from '../operations/stack-binding';
import { parseReceiptQuantity } from '../../machine/receipt-codec';
import { EVEN_HEX_RE, getJsonRpcBatchSender, type RpcBatchRequest, type RpcBatchResponse } from '../rpc-utils';
import { RpcAnswerError, RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { assertRpcChainIdRaw } from './rpc-network';
import { deploymentReceipts } from './xlnc-deployment-receipt';

export const readRpcReplicaAddresses = (config: JAdapterConfig): JAdapterAddresses => {
  const replica = config.fromReplica;
  if (!replica) return { account: '', depository: '', entityRegistry: '', clauseEvaluator: '' };
  return {
    account: firstAddress(replica.contracts?.account),
    depository: firstAddress(replica.contracts?.depository),
    entityRegistry: firstAddress(replica.contracts?.entityRegistry),
    clauseEvaluator: firstAddress(replica.contracts?.clauseEvaluator),
  };
};

const verifyEntityRegistryDeploymentReceipts = (
  receipts: unknown,
  address: string,
  deploymentBlock: number,
): void => {
  if (receipts === null) {
    throw new Error(`RPC_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_MISSING:${deploymentBlock}`);
  }
  if (!Array.isArray(receipts)) {
    throw new Error(`RPC_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:${deploymentBlock}`);
  }
  const normalizedAddress = address.toLowerCase();
  for (const raw of receipts) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`RPC_ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_INVALID:${deploymentBlock}`);
    }
    const receipt = raw as Record<string, unknown>;
    if (
      typeof receipt['contractAddress'] === 'string' &&
      receipt['contractAddress'].toLowerCase() === normalizedAddress &&
      parseReceiptQuantity(receipt['blockNumber'], 'DEPLOYMENT_BLOCK_NUMBER') === BigInt(deploymentBlock) &&
      parseReceiptQuantity(receipt['status'], 'DEPLOYMENT_STATUS') === 1n
    ) {
      return;
    }
  }
  throw new Error(`RPC_ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_MISSING:${deploymentBlock}`);
};

const assertEntityRegistryDeploymentOrigin = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  address: string,
  deploymentBlock: number,
): Promise<void> => {
  // The watcher begins at deploymentBlock - 1, so a caller must not be able to
  // claim a later block and skip earlier board registrations. Prove the exact
  // contract-creation receipt instead of reading historical account state:
  // production RPCs commonly retain blocks and receipts while pruning old
  // state tries. Requiring archive state here made a valid durable replica
  // impossible to restore even though the immutable creation evidence still
  // existed. Current bytecode is verified separately by readiness binding.
  let receipts: unknown;
  try {
    receipts = await provider.send('eth_getBlockReceipts', [ethers.toQuantity(deploymentBlock)]);
  } catch (error) {
    throw new Error(
      `RPC_ENTITY_REGISTRY_DEPLOYMENT_ORIGIN_UNAVAILABLE:${deploymentBlock}`,
      { cause: error },
    );
  }
  const origin = await deploymentReceipts(config, receipts, address, deploymentBlock);
  verifyEntityRegistryDeploymentReceipts(origin, address, deploymentBlock);
};

type AttachmentOptions = Readonly<{
  onInitialLatestHeader?: (raw: unknown, fetchedAt: number) => void;
  onChainIdVerified?: (chainId: number) => void;
}>;

const requireBatchResult = (responses: Map<number, RpcBatchResponse>, id: number, label: string): unknown => {
  const item = responses.get(id);
  if (!item) throw new RpcTransportUnavailableError(`RPC_ATTACH_BATCH_RESPONSE_MISSING:${id}:${label}`);
  if (item.error) {
    throw new RpcAnswerError(`RPC_ATTACH_BATCH_CALL_FAILED:${id}:${label}:${String(item.error.message || 'unknown')}`);
  }
  if (!Object.hasOwn(item, 'result')) {
    throw new RpcTransportUnavailableError(`RPC_ATTACH_BATCH_RESULT_MISSING:${id}:${label}`);
  }
  return item.result;
};

const assertDeployedCodes = (codes: readonly string[], addresses: JAdapterAddresses): void => {
  if (codes.some(code => code === '0x')) {
    throw new Error(
      '[JAdapter:rpc] fromReplica contract addresses have no code on chain: ' +
        `account=${addresses.account} code=${codes[0]} depository=${addresses.depository} code=${codes[1]} ` +
        `entityRegistry=${addresses.entityRegistry} code=${codes[2]} ` +
        `clauseEvaluator=${addresses.clauseEvaluator} code=${codes[3]}`,
    );
  }
};

const settleOutcome = <T>(promise: Promise<T>) =>
  promise.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  );

const attachRpcReplicaContractsBatched = async (
  sendBatch: NonNullable<ReturnType<typeof getJsonRpcBatchSender>>,
  config: JAdapterConfig,
  addresses: JAdapterAddresses,
  deploymentBlock: number,
  wantLatestHeader: boolean,
  options?: AttachmentOptions,
): Promise<{ codes: string[]; rpcChainId: number }> => {
  const depositoryIface = Depository__factory.createInterface();
  const registryIface = EntityRegistry__factory.createInterface();
  const batch: RpcBatchRequest[] = [
    { id: 1, jsonrpc: '2.0', method: 'eth_chainId', params: [] },
    { id: 2, jsonrpc: '2.0', method: 'eth_getCode', params: [addresses.account, 'latest'] },
    { id: 3, jsonrpc: '2.0', method: 'eth_getCode', params: [addresses.depository, 'latest'] },
    { id: 4, jsonrpc: '2.0', method: 'eth_getCode', params: [addresses.entityRegistry, 'latest'] },
    { id: 5, jsonrpc: '2.0', method: 'eth_getCode', params: [addresses.clauseEvaluator, 'latest'] },
    { id: 6, jsonrpc: '2.0', method: 'eth_getBlockReceipts', params: [ethers.toQuantity(deploymentBlock)] },
    { id: 7, jsonrpc: '2.0', method: 'eth_call', params: [{ to: addresses.depository, data: depositoryIface.encodeFunctionData('entityRegistry') }, 'latest'] },
    { id: 8, jsonrpc: '2.0', method: 'eth_call', params: [{ to: addresses.entityRegistry, data: registryIface.encodeFunctionData('shareDepository') }, 'latest'] },
  ];
  if (wantLatestHeader) {
    batch.push({ id: 9, jsonrpc: '2.0', method: 'eth_getBlockByNumber', params: ['latest', false] });
  }
  const fetchedAt = Date.now();
  const responses = await sendBatch(batch);
  const rpcChainId = assertRpcChainIdRaw(requireBatchResult(responses, 1, 'eth_chainId'), config.chainId);
  const codes = [2, 3, 4, 5].map(id => {
    const code = requireBatchResult(responses, id, 'eth_getCode');
    if (typeof code !== 'string' || !EVEN_HEX_RE.test(code)) {
      throw new RpcTransportUnavailableError(`RPC_ATTACH_CODE_INVALID:${id}`);
    }
    return code.toLowerCase();
  });
  // Check deployed bytecode before decoding receipts or binding eth_call replies so an empty contract fails with a clear message.
  assertDeployedCodes(codes, addresses);
  const receiptsItem = responses.get(6);
  if (receiptsItem?.error) {
    throw new RpcAnswerError(
      `RPC_ENTITY_REGISTRY_DEPLOYMENT_ORIGIN_UNAVAILABLE:${deploymentBlock}:${String(receiptsItem.error.message || 'rpc error')}`,
    );
  }
  if (!receiptsItem || !Object.hasOwn(receiptsItem, 'result')) {
    throw new RpcTransportUnavailableError(`RPC_ENTITY_REGISTRY_DEPLOYMENT_ORIGIN_UNAVAILABLE:${deploymentBlock}`);
  }
  const origin = await deploymentReceipts(config, receiptsItem.result, addresses.entityRegistry, deploymentBlock);
  verifyEntityRegistryDeploymentReceipts(origin, addresses.entityRegistry, deploymentBlock);
  const linkedRaw = requireBatchResult(responses, 7, 'depository.entityRegistry');
  const reverseRaw = requireBatchResult(responses, 8, 'entityRegistry.shareDepository');
  if (
    typeof linkedRaw !== 'string' || !EVEN_HEX_RE.test(linkedRaw) ||
    typeof reverseRaw !== 'string' || !EVEN_HEX_RE.test(reverseRaw)
  ) {
    throw new RpcTransportUnavailableError('RPC_ATTACH_BINDING_RESULT_INVALID');
  }
  const linked = depositoryIface.decodeFunctionResult('entityRegistry', linkedRaw)[0];
  const reverseLinked = registryIface.decodeFunctionResult('shareDepository', reverseRaw)[0];
  assertDepositoryEntityRegistryBindingValues('rpc_from_replica', addresses.depository, addresses.entityRegistry, linked, {
    linkedShareDepository: reverseLinked,
  });
  if (wantLatestHeader) {
    const latestItem = responses.get(9);
    if (latestItem && !latestItem.error && Object.hasOwn(latestItem, 'result')) {
      options?.onInitialLatestHeader?.(latestItem.result, fetchedAt);
    }
  }
  return { codes, rpcChainId };
};

export const attachRpcReplicaContracts = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
  options?: AttachmentOptions,
): Promise<void> => {
  if (!config.fromReplica) return;
  if (!Number.isSafeInteger(state.entityRegistryDeploymentBlock) || state.entityRegistryDeploymentBlock < 1) {
    throw new Error('RPC_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_REQUIRED');
  }
  const missing = Object.entries(addresses)
    .filter(([, address]) => !address)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`fromReplica: Missing required addresses (${missing.join(', ')})`);
  }
  rpcLog.info('contracts.connect_from_replica.start', { chainId: config.chainId, ...addresses });
  // Contract instantiation is pure local JS. Overlap binding verification and
  // the initial EVM latest-header fetch with code/origin checks in Wave 1.
  const account = Court__factory.connect(addresses.account, signer);
  const depository = Depository__factory.connect(addresses.depository, signer);
  const entityRegistry = EntityRegistry__factory.connect(addresses.entityRegistry, signer);
  const clauseEvaluator = ClauseEvaluator__factory.connect(addresses.clauseEvaluator, signer);
  const wantLatestHeader = config.mode !== 'tron' && config.watchOnly === true && Boolean(options?.onInitialLatestHeader);
  const sendBatch = config.mode !== 'tron' && options?.onChainIdVerified ? getJsonRpcBatchSender(provider) : undefined;
  if (sendBatch) {
    const batched = await attachRpcReplicaContractsBatched(
      sendBatch, config, addresses, state.entityRegistryDeploymentBlock, wantLatestHeader, options,
    );
    options?.onChainIdVerified?.(batched.rpcChainId);
  } else {
    const [codeResults, originResult, bindingResult, latestHeaderResult] = await Promise.all([
      Promise.all([
        settleOutcome(provider.getCode(addresses.account)),
        settleOutcome(provider.getCode(addresses.depository)),
        settleOutcome(provider.getCode(addresses.entityRegistry)),
        settleOutcome(provider.getCode(addresses.clauseEvaluator)),
      ]),
      settleOutcome(assertEntityRegistryDeploymentOrigin(
        config,
        provider,
        addresses.entityRegistry,
        state.entityRegistryDeploymentBlock,
      )),
      settleOutcome(assertDepositoryEntityRegistryBinding(
        'rpc_from_replica',
        depository,
        addresses.entityRegistry,
        entityRegistry,
      )),
      wantLatestHeader
        ? settleOutcome(provider.send('eth_getBlockByNumber', ['latest', false]).then(raw => ({ raw, fetchedAt: Date.now() })))
        : Promise.resolve(null),
    ]);
    // Every Wave-1 RPC call above is already settled, so throwing here cannot
    // leave sibling reads in XlnJsonRpcProvider.pendingReads during destroy().
    const codes: string[] = [];
    for (const result of codeResults) {
      if (!result.ok) throw result.error;
      codes.push(result.value);
    }
    assertDeployedCodes(codes, addresses);
    if (!originResult.ok) throw originResult.error;
    if (!bindingResult.ok) throw bindingResult.error;
    if (latestHeaderResult?.ok) options?.onInitialLatestHeader?.(latestHeaderResult.value.raw, latestHeaderResult.value.fetchedAt);
  }
  state.account = account;
  state.depository = depository;
  state.entityRegistry = entityRegistry;
  state.clauseEvaluator = clauseEvaluator;
  addresses.account = ethers.getAddress(addresses.account);
  addresses.depository = ethers.getAddress(addresses.depository);
  addresses.entityRegistry = ethers.getAddress(addresses.entityRegistry);
  addresses.clauseEvaluator = ethers.getAddress(addresses.clauseEvaluator);
  state.deployed = true;
  state.bindingVerified = true;
};
