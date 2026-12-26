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
import { assertDepositoryEntityRegistryBinding } from '../operations/stack-binding';
import { parseReceiptQuantity } from '../../machine/receipt-codec';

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

const assertEntityRegistryDeploymentOrigin = async (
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

type AttachmentOptions = Readonly<{
  onInitialLatestHeader?: (raw: unknown, fetchedAt: number) => void;
}>;

const settleOutcome = <T>(promise: Promise<T>) =>
  promise.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  );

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
  const [codeResults, originResult, bindingResult, latestHeaderResult] = await Promise.all([
    Promise.all([
      settleOutcome(provider.getCode(addresses.account)),
      settleOutcome(provider.getCode(addresses.depository)),
      settleOutcome(provider.getCode(addresses.entityRegistry)),
      settleOutcome(provider.getCode(addresses.clauseEvaluator)),
    ]),
    settleOutcome(assertEntityRegistryDeploymentOrigin(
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
  if (codes.some(code => code === '0x')) {
    throw new Error(
      '[JAdapter:rpc] fromReplica contract addresses have no code on chain: ' +
        `account=${addresses.account} code=${codes[0]} depository=${addresses.depository} code=${codes[1]} ` +
        `entityRegistry=${addresses.entityRegistry} code=${codes[2]} ` +
        `clauseEvaluator=${addresses.clauseEvaluator} code=${codes[3]}`,
    );
  }
  if (!originResult.ok) throw originResult.error;
  if (!bindingResult.ok) throw bindingResult.error;
  state.account = account;
  state.depository = depository;
  state.entityRegistry = entityRegistry;
  state.clauseEvaluator = clauseEvaluator;
  addresses.account = await state.account.getAddress();
  addresses.depository = await state.depository.getAddress();
  addresses.entityRegistry = await state.entityRegistry.getAddress();
  addresses.clauseEvaluator = await state.clauseEvaluator.getAddress();
  state.deployed = true;
  state.bindingVerified = true;
  if (latestHeaderResult?.ok) options?.onInitialLatestHeader?.(latestHeaderResult.value.raw, latestHeaderResult.value.fetchedAt);
};
