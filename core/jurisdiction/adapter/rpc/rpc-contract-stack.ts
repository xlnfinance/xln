import type { ContractRunner, Signer } from 'ethers';
import { ethers } from 'ethers';
import type {
  Court,
  ClauseEvaluator,
  Depository,
  EntityRegistry,
} from '../../../../jurisdictions/typechain-types/index.ts';
import {
  Court__factory,
  ClauseEvaluator__factory,
  Depository__factory,
  DepositoryOps__factory,
  ERC20Mock__factory,
  EntityRegistry__factory,
  HankoVerifier__factory,
  HashLadderRegistry__factory,
} from '../../../../jurisdictions/typechain-types/index.ts';
import {
  TOKEN_REGISTRATION_AMOUNT,
  defaultTokensForJurisdiction,
  getDefaultTokenSupply,
} from '../../machine/config/default-tokens';
import { requireUsableContractAddress } from '../../machine/contract-address';
import { DEV_CHAIN_IDS, XLNC_CHAIN_ID, XLNC_GAS_LIMIT } from '../chain-ids';
import type { RpcChainIo } from './rpc-chain-io';
import { rpcLog } from '../rpc-public';
import { encodeSingleSignerFoundationBoardPayload } from '../../../hanko/onchain-domain';
import { linkArtifactBytecode } from '../rpc-utils';
import { assertDepositoryEntityRegistryBinding } from '../operations/stack-binding';
import type { JAdapterAddresses, JAdapterConfig } from '../types';

import {
  attachRpcReplicaContracts,
  readRpcReplicaAddresses,
} from './rpc-contract-attachment';

export type RpcContractStackState = {
  account?: Court;
  depository?: Depository;
  entityRegistry?: EntityRegistry;
  clauseEvaluator?: ClauseEvaluator;
  deployed: boolean;
  bindingVerified: boolean;
  entityRegistryDeploymentBlock: number;
};

export type RpcContractStack = {
  readonly account: Court;
  readonly depository: Depository;
  readonly entityRegistry: EntityRegistry;
  readonly clauseEvaluator: ClauseEvaluator;
  readonly addresses: JAdapterAddresses;
  readonly entityRegistryDeploymentBlock: number;
  readonly bindingVerified: boolean;
  deploy(): Promise<void>;
  verifyBinding(context: string): Promise<void>;
  markBindingUnverified(): void;
  removeAllListeners(): void;
  getDepositoryAddress(): Promise<string>;
  getEntityRegistryAddress(): Promise<string>;
};

const requireContract = <T>(label: string, contract: T | undefined): T => {
  if (!contract) throw new Error(`RPC_${label.toUpperCase()}_UNAVAILABLE`);
  return contract;
};

const deployAccount = async (
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
): Promise<void> => {
  const contract = await new Court__factory(signer).deploy();
  await contract.waitForDeployment();
  addresses.account = await contract.getAddress();
  state.account = contract;
};

const deployEntityRegistry = async (
  config: JAdapterConfig,
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
): Promise<void> => {
  const verifier = await new HankoVerifier__factory(signer).deploy();
  await verifier.waitForDeployment();
  const verifierAddress = await verifier.getAddress();
  const bytecode = linkArtifactBytecode(EntityRegistry__factory.bytecode, {
    // Hardhat 3 prefixes the project's own compiled source paths with
    // "project/" in the fully-qualified names it uses for link references
    // (distinguishing the local project root from dependency source roots).
    // solc derives each __$...$__ placeholder from this exact string, so the
    // prefix must match here for manual bytecode linking to find it.
    'project/solidity/HankoVerifier.sol:HankoVerifier': verifierAddress,
  });
  const factory = new ethers.ContractFactory(EntityRegistry__factory.abi, bytecode, signer);
  const foundationRecipient = await signer.getAddress();
  const deployedContract = await factory.deploy(
    foundationRecipient,
    encodeSingleSignerFoundationBoardPayload(foundationRecipient),
  );
  await deployedContract.waitForDeployment();
  const receipt = await deployedContract.deploymentTransaction()?.wait();
  if (!receipt || !Number.isSafeInteger(receipt.blockNumber)) {
    throw new Error('ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_MISSING');
  }
  state.entityRegistryDeploymentBlock = receipt.blockNumber;
  addresses.entityRegistry = await deployedContract.getAddress();
  state.entityRegistry = EntityRegistry__factory.connect(addresses.entityRegistry, signer);
  rpcLog.debug('contracts.deploy.entity_registry', {
    chainId: config.chainId,
    entityRegistry: addresses.entityRegistry,
    foundationRecipient,
    hankoVerifier: verifierAddress,
  });
};

export const resolveDepositoryDeployGas = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  estimate: () => Promise<bigint>,
): Promise<bigint> => {
  // XLNC's linked creation code alone exceeds the generic block-minus-1M allowance.
  if (config.chainId === XLNC_CHAIN_ID) {
    const gas = await estimate();
    if (gas <= 0n || gas > BigInt(XLNC_GAS_LIMIT)) throw new Error(`XLNC_DEPOSITORY_DEPLOY_GAS_INVALID:${gas}`);
    return gas;
  }
  if (DEV_CHAIN_IDS.has(config.chainId)) {
    return BigInt(process.env['JADAPTER_DEPLOY_GAS_LIMIT'] ?? '60000000');
  }
  let gasLimit = 30_000_000n;
  try {
    const latestBlock = await provider.getBlock('latest');
    if (latestBlock?.gasLimit) {
      const margin = 1_000_000n;
      gasLimit = latestBlock.gasLimit > margin ? latestBlock.gasLimit - margin : latestBlock.gasLimit;
    }
  } catch (error) {
    rpcLog.warn('contracts.deploy.gas_limit_lookup_failed', {
      chainId: config.chainId,
      defaultGasLimit: gasLimit.toString(),
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return gasLimit;
};

const deployDepository = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
): Promise<void> => {
  const ops = await new DepositoryOps__factory(signer).deploy();
  await ops.waitForDeployment();
  const registry = await new HashLadderRegistry__factory(signer).deploy();
  await registry.waitForDeployment();
  const bytecode = linkArtifactBytecode(Depository__factory.bytecode, {
    // See the matching comment in deployEntityRegistry: Hardhat 3 prefixes
    // the project's own source paths with "project/" in fully-qualified
    // names used for link-reference placeholders.
    'project/solidity/Court.sol:Court': addresses.account,
    'project/solidity/DepositoryOps.sol:DepositoryOps': await ops.getAddress(),
    'project/solidity/HashLadderRegistry.sol:HashLadderRegistry': await registry.getAddress(),
  });
  const factory = new ethers.ContractFactory(Depository__factory.abi, bytecode, signer as ContractRunner);
  const args = [addresses.entityRegistry, addresses.clauseEvaluator] as const;
  const gasLimit = await resolveDepositoryDeployGas(config, provider, async () =>
    signer.estimateGas(await factory.getDeployTransaction(...args)),
  );
  const contract = await factory.deploy(...args, { gasLimit });
  await contract.waitForDeployment();
  addresses.depository = await contract.getAddress();
  state.depository = Depository__factory.connect(addresses.depository, signer);
};

const deployClauseEvaluator = async (
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
): Promise<void> => {
  const contract = await new ClauseEvaluator__factory(signer).deploy();
  await contract.waitForDeployment();
  addresses.clauseEvaluator = await contract.getAddress();
  state.clauseEvaluator = contract;
};

const deployBootstrapTokens = async (
  config: JAdapterConfig,
  signer: Signer,
  chainIo: RpcChainIo,
  addresses: JAdapterAddresses,
  depository: Depository,
): Promise<string[]> => {
  // Local-dev mint/list authority does not exist on programmable production Js.
  // Deploy their real contract stack without creating development assets.
  if (!DEV_CHAIN_IDS.has(config.chainId) || config.devGenesisTokens === 'none') return [];
  const tokens = defaultTokensForJurisdiction({ chainId: config.chainId });
  for (const token of tokens) {
    const supply = getDefaultTokenSupply(token.decimals);
    const contract = await new ERC20Mock__factory(signer).deploy(token.name, token.symbol, token.decimals, supply);
    await contract.waitForDeployment();
    const tokenAddress = await contract.getAddress();
    await chainIo.waitForReceipt(
      await contract.mint(addresses.depository, supply, await chainIo.buildFeeOverrides()),
      `erc20.mint-to-depository.${token.symbol}`,
    );
    await chainIo.waitForReceipt(
      await contract.approve(addresses.depository, TOKEN_REGISTRATION_AMOUNT, await chainIo.buildFeeOverrides()),
      `erc20.approve.${token.symbol}`,
    );
    const registration = await depository.adminRegisterExternalToken(
      {
        entity: ethers.ZeroHash,
        contractAddress: tokenAddress,
        externalTokenId: 0,
        tokenType: 0,
        internalTokenId: 0,
        amount: TOKEN_REGISTRATION_AMOUNT,
      },
      await chainIo.buildFeeOverrides(),
    );
    await chainIo.waitForReceipt(registration, `depository.externalTokenToReserve.${token.symbol}`);
    const tokenId = (await depository.getTokensLength()) - 1n;
    if (tokenId === 0n) throw new Error(`JADAPTER_BOOTSTRAP_TOKEN_REGISTRATION_FAILED:${token.symbol}`);
  }
  return tokens.map(token => token.symbol);
};

export const createRpcContractStack = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  chainIo: RpcChainIo,
): Promise<RpcContractStack> => {
  const addresses = readRpcReplicaAddresses(config);
  const state: RpcContractStackState = {
    deployed: false,
    bindingVerified: false,
    entityRegistryDeploymentBlock: Number(config.fromReplica?.entityRegistryDeploymentBlock ?? 0),
  };
  await attachRpcReplicaContracts(config, provider, signer, addresses, state);
  const verifyBinding = async (context: string): Promise<void> => {
    state.bindingVerified = false;
    await assertDepositoryEntityRegistryBinding(
      context,
      requireContract('depository', state.depository),
      addresses.entityRegistry,
      requireContract('entity_registry', state.entityRegistry),
    );
    state.bindingVerified = true;
  };
  if (state.deployed) {
    await verifyBinding('rpc_from_replica');
    rpcLog.info('contracts.connected', { chainId: config.chainId, ...addresses });
  }
  const deploy = async (): Promise<void> => {
    if (state.deployed) {
      await verifyBinding('rpc_reuse_existing');
      rpcLog.info('contracts.reuse_existing', { chainId: config.chainId });
      return;
    }
    rpcLog.info('contracts.deploy.start', { chainId: config.chainId });
    await deployAccount(signer, addresses, state);
    await deployEntityRegistry(config, signer, addresses, state);
    await deployClauseEvaluator(signer, addresses, state);
    await deployDepository(config, provider, signer, addresses, state);
    await chainIo.waitForReceipt(
      await requireContract('entity_registry', state.entityRegistry).bindShareDepository(
        addresses.depository,
        await chainIo.buildFeeOverrides(),
      ),
      'entity-registry.bind-share-depository',
    );
    await verifyBinding('rpc_deploy');
    const tokens = await deployBootstrapTokens(
      config,
      signer,
      chainIo,
      addresses,
      requireContract('depository', state.depository),
    );
    state.deployed = true;
    rpcLog.info('contracts.deploy.ready', { chainId: config.chainId, tokens, ...addresses });
  };
  return {
    get account() { return requireContract('account', state.account); },
    get depository() { return requireContract('depository', state.depository); },
    get entityRegistry() { return requireContract('entity_registry', state.entityRegistry); },
    get clauseEvaluator() { return requireContract('clause_evaluator', state.clauseEvaluator); },
    get addresses() { return addresses; },
    get entityRegistryDeploymentBlock() {
      if (!Number.isSafeInteger(state.entityRegistryDeploymentBlock) || state.entityRegistryDeploymentBlock < 1) {
        throw new Error('ENTITY_REGISTRY_DEPLOYMENT_BLOCK_UNAVAILABLE');
      }
      return state.entityRegistryDeploymentBlock;
    },
    get bindingVerified() { return state.bindingVerified; },
    deploy,
    verifyBinding,
    markBindingUnverified: () => { state.bindingVerified = false; },
    removeAllListeners: () => {
      state.depository?.removeAllListeners();
      state.entityRegistry?.removeAllListeners();
    },
    getDepositoryAddress: async () =>
      requireUsableContractAddress('depository', state.depository
        ? await state.depository.getAddress()
        : addresses.depository),
    getEntityRegistryAddress: async () =>
      requireUsableContractAddress('entity_registry', state.entityRegistry
        ? await state.entityRegistry.getAddress()
        : addresses.entityRegistry),
  };
};
