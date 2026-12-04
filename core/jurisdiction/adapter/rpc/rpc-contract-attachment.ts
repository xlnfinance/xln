import type { Signer } from 'ethers';
import { ethers } from 'ethers';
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

export const attachRpcReplicaContracts = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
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
  const [codes, originResult] = await Promise.all([
    Promise.all([
      provider.getCode(addresses.account),
      provider.getCode(addresses.depository),
      provider.getCode(addresses.entityRegistry),
      provider.getCode(addresses.clauseEvaluator),
    ]),
    assertEntityRegistryDeploymentOrigin(
      provider,
      addresses.entityRegistry,
      state.entityRegistryDeploymentBlock,
    ).then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    ),
  ]);
  if (codes.some(code => code === '0x')) {
    throw new Error(
      '[JAdapter:rpc] fromReplica contract addresses have no code on chain: ' +
        `account=${addresses.account} code=${codes[0]} depository=${addresses.depository} code=${codes[1]} ` +
        `entityRegistry=${addresses.entityRegistry} code=${codes[2]} ` +
        `clauseEvaluator=${addresses.clauseEvaluator} code=${codes[3]}`,
    );
  }
  if (!originResult.ok) throw originResult.error;
  state.account = Court__factory.connect(addresses.account, signer);
  state.depository = Depository__factory.connect(addresses.depository, signer);
  state.entityRegistry = EntityRegistry__factory.connect(addresses.entityRegistry, signer);
  state.clauseEvaluator = ClauseEvaluator__factory.connect(addresses.clauseEvaluator, signer);
  addresses.account = await state.account.getAddress();
  addresses.depository = await state.depository.getAddress();
  addresses.entityRegistry = await state.entityRegistry.getAddress();
  addresses.clauseEvaluator = await state.clauseEvaluator.getAddress();
  state.deployed = true;
};
