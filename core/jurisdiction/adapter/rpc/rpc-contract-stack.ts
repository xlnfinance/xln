import { ethers, type ContractRunner, type Signer } from 'ethers';
import {
  Court__factory,
  ClauseEvaluator__factory,
  Depository__factory,
  DepositoryOps__factory,
  ERC20Mock__factory,
  EntityRegistry__factory,
  EntityRegistryOps__factory,
  HankoVerifier__factory,
  HashLadderRegistry__factory,
  type Court,
  type ClauseEvaluator,
  type Depository,
  type EntityRegistry,
} from '../../../../jurisdictions/typechain-types/index.ts';
import {
  TOKEN_REGISTRATION_AMOUNT,
  defaultTokensForJurisdiction,
  getDefaultTokenSupply,
} from '../../machine/config/default-tokens';
import { requireUsableContractAddress } from '../../machine/contract-address';
import { DEV_CHAIN_IDS, isTronChainId } from '../chain-ids';
import type { RpcChainIo } from './rpc-chain-io';
import { rpcLog } from '../rpc-public';
import { encodeSingleSignerFoundationBoardPayload } from '../../../hanko/onchain-domain';
import { linkArtifactBytecode } from '../rpc-utils';
import { describeDeployGas, preflightDeployGas } from '../stack-manager/artifacts';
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

/** The gas limit the preflight checked for one creation, the nonce that fixes its address, and the expected CREATE address. */
type CreationSend = Readonly<{ gasLimit: bigint; nonce: number }>;
type PlannedUnit = Readonly<{ unit: string; send: CreationSend; address: string }>;
type StackDeployPlan = Readonly<Record<
  'account' | 'hankoVerifier' | 'entityRegistryOps' | 'entityRegistry' | 'clauseEvaluator' | 'depositoryOps' | 'hashLadderRegistry' | 'depository',
  PlannedUnit
>>;

const assertPlannedAddress = (planned: PlannedUnit, actual: string): string => {
  if (actual.toLowerCase() !== planned.address.toLowerCase()) {
    throw new Error(`STACK_DEPLOY_ADDRESS_MISMATCH:${planned.unit}:expected=${planned.address}:actual=${actual}`);
  }
  return actual;
};

const deployAccount = async (
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
  plan: StackDeployPlan,
): Promise<void> => {
  const contract = await new Court__factory(signer).deploy(plan.account.send);
  await contract.waitForDeployment();
  addresses.account = assertPlannedAddress(plan.account, await contract.getAddress());
  state.account = contract;
};

// Hardhat 3 prefixes the project's own compiled source paths with "project/"
// in the fully-qualified names it uses for link references (distinguishing the
// local project root from dependency source roots). solc derives each
// __$...$__ placeholder from this exact string, so the prefix must match here
// for manual bytecode linking to find it.
const entityRegistryFactory = (
  signer: Signer,
  libraries: Readonly<{ hankoVerifier: string; entityRegistryOps: string }>,
): ethers.ContractFactory =>
  new ethers.ContractFactory(
    EntityRegistry__factory.abi,
    linkArtifactBytecode(EntityRegistry__factory.bytecode, {
      'project/solidity/HankoVerifier.sol:HankoVerifier': libraries.hankoVerifier,
      'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': libraries.entityRegistryOps,
    }),
    signer,
  );

const depositoryFactory = (
  signer: Signer,
  libraries: Readonly<{ account: string; depositoryOps: string; hashLadderRegistry: string }>,
): ethers.ContractFactory =>
  new ethers.ContractFactory(
    Depository__factory.abi,
    linkArtifactBytecode(Depository__factory.bytecode, {
      'project/solidity/Court.sol:Court': libraries.account,
      'project/solidity/DepositoryOps.sol:DepositoryOps': libraries.depositoryOps,
      'project/solidity/HashLadderRegistry.sol:HashLadderRegistry': libraries.hashLadderRegistry,
    }),
    signer as ContractRunner,
  );

/**
 * The seven creations in the order deploy() sends them. No constructor calls
 * another unit, so each can be estimated before any exists; the CREATE
 * addresses stand in for the linked libraries and constructor arguments.
 *
 * Invariant: each creation is sent with the gas limit checked here and the
 * nonce its planned address was derived from. Nothing is estimated again at
 * send time, and a transaction of this signer that lands in between makes the
 * next pinned nonce stale, so the node refuses the send before a contract can
 * appear at an address the others were not linked to.
 */
const preflightStackDeployGas = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
): Promise<StackDeployPlan> => {
  if (config.mode === 'tron' || isTronChainId(config.chainId)) {
    throw new Error(`STACK_DEPLOY_TRON_RPC_UNSUPPORTED:${config.chainId}`);
  }
  const [from, nonce, block] = await Promise.all([
    signer.getAddress(),
    signer.getNonce('pending'),
    provider.getBlock('latest'),
  ]);
  if (!block) throw new Error('STACK_DEPLOY_LATEST_BLOCK_UNAVAILABLE');
  const planned = (offset: number): string => ethers.getCreateAddress({ from, nonce: nonce + offset });
  const creation = async (unit: string, factory: ethers.ContractFactory, ...args: unknown[]) =>
    ({ unit, data: (await factory.getDeployTransaction(...args)).data });
  const rows = await preflightDeployGas(
    // config.chainId keys the cap table: createRpcAdapter refuses to build this
    // stack unless eth_chainId of the provider equals it (readAndAssertRpcChainId).
    { chainId: config.chainId, blockGasLimit: block.gasLimit },
    [
      await creation('Court', new Court__factory(signer)),
      await creation('HankoVerifier', new HankoVerifier__factory(signer)),
      await creation('EntityRegistryOps', new EntityRegistryOps__factory(signer)),
      await creation(
        'EntityRegistry',
        entityRegistryFactory(signer, { hankoVerifier: planned(1), entityRegistryOps: planned(2) }),
        from,
        encodeSingleSignerFoundationBoardPayload(from),
      ),
      await creation('ClauseEvaluator', new ClauseEvaluator__factory(signer)),
      await creation('DepositoryOps', new DepositoryOps__factory(signer)),
      await creation('HashLadderRegistry', new HashLadderRegistry__factory(signer)),
      await creation(
        'Depository',
        depositoryFactory(signer, { account: planned(0), depositoryOps: planned(5), hashLadderRegistry: planned(6) }),
        planned(3),
        planned(4),
      ),
    ],
    data => signer.estimateGas({ data }),
  );
  rpcLog.info('contracts.deploy.gas_preflight', { chainId: config.chainId, units: rows.map(describeDeployGas) });
  const send = (offset: number): PlannedUnit => {
    const row = rows[offset];
    if (!row) throw new Error(`STACK_DEPLOY_PLAN_UNIT_MISSING:${offset}`);
    return { unit: row.unit, send: { gasLimit: row.gasLimit, nonce: nonce + offset }, address: planned(offset) };
  };
  return {
    account: send(0),
    hankoVerifier: send(1),
    entityRegistryOps: send(2),
    entityRegistry: send(3),
    clauseEvaluator: send(4),
    depositoryOps: send(5),
    hashLadderRegistry: send(6),
    depository: send(7),
  };
};

const deployEntityRegistry = async (
  config: JAdapterConfig,
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
  plan: StackDeployPlan,
): Promise<void> => {
  const verifier = await new HankoVerifier__factory(signer).deploy(plan.hankoVerifier.send);
  await verifier.waitForDeployment();
  const verifierAddress = assertPlannedAddress(plan.hankoVerifier, await verifier.getAddress());
  const registryOps = await new EntityRegistryOps__factory(signer).deploy(plan.entityRegistryOps.send);
  await registryOps.waitForDeployment();
  const registryOpsAddress = assertPlannedAddress(plan.entityRegistryOps, await registryOps.getAddress());
  const foundationRecipient = await signer.getAddress();
  const deployedContract = await entityRegistryFactory(signer, {
    hankoVerifier: verifierAddress,
    entityRegistryOps: registryOpsAddress,
  }).deploy(
    foundationRecipient,
    encodeSingleSignerFoundationBoardPayload(foundationRecipient),
    plan.entityRegistry.send,
  );
  await deployedContract.waitForDeployment();
  const receipt = await deployedContract.deploymentTransaction()?.wait();
  if (!receipt || !Number.isSafeInteger(receipt.blockNumber)) {
    throw new Error('ENTITY_REGISTRY_DEPLOYMENT_RECEIPT_MISSING');
  }
  state.entityRegistryDeploymentBlock = receipt.blockNumber;
  addresses.entityRegistry = assertPlannedAddress(plan.entityRegistry, await deployedContract.getAddress());
  state.entityRegistry = EntityRegistry__factory.connect(addresses.entityRegistry, signer);
  rpcLog.debug('contracts.deploy.entity_registry', {
    chainId: config.chainId,
    entityRegistry: addresses.entityRegistry,
    foundationRecipient,
    hankoVerifier: verifierAddress,
  });
};

const deployDepository = async (
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
  plan: StackDeployPlan,
): Promise<void> => {
  const ops = await new DepositoryOps__factory(signer).deploy(plan.depositoryOps.send);
  await ops.waitForDeployment();
  const registry = await new HashLadderRegistry__factory(signer).deploy(plan.hashLadderRegistry.send);
  await registry.waitForDeployment();
  const contract = await depositoryFactory(signer, {
    account: addresses.account,
    depositoryOps: assertPlannedAddress(plan.depositoryOps, await ops.getAddress()),
    hashLadderRegistry: assertPlannedAddress(plan.hashLadderRegistry, await registry.getAddress()),
  }).deploy(addresses.entityRegistry, addresses.clauseEvaluator, plan.depository.send);
  await contract.waitForDeployment();
  addresses.depository = assertPlannedAddress(plan.depository, await contract.getAddress());
  state.depository = Depository__factory.connect(addresses.depository, signer);
};

const deployClauseEvaluator = async (
  signer: Signer,
  addresses: JAdapterAddresses,
  state: RpcContractStackState,
  plan: StackDeployPlan,
): Promise<void> => {
  const contract = await new ClauseEvaluator__factory(signer).deploy(plan.clauseEvaluator.send);
  await contract.waitForDeployment();
  addresses.clauseEvaluator = assertPlannedAddress(plan.clauseEvaluator, await contract.getAddress());
  state.clauseEvaluator = contract;
};

/**
 * Overrides for a send that could not be part of the preflight: its target has
 * no code until the creations are mined, so the node can only estimate it now.
 * It still never leaves above the cap: an over-cap estimate throws
 * J_GAS_ESTIMATE_OVER_CAP here, before this transaction is broadcast.
 */
const cappedOverrides = async (
  chainIo: RpcChainIo,
  estimate: () => Promise<bigint>,
): Promise<{ gasLimit: bigint } & Awaited<ReturnType<RpcChainIo['buildFeeOverrides']>>> => ({
  gasLimit: await chainIo.estimateGas(estimate),
  ...await chainIo.buildFeeOverrides(),
});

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
  for (const [index, token] of tokens.entries()) {
    const supply = getDefaultTokenSupply(token.decimals);
    const factory = new ERC20Mock__factory(signer);
    const constructorArgs = [token.name, token.symbol, token.decimals, supply] as const;
    const creation = await factory.getDeployTransaction(...constructorArgs);
    const contract = await factory.deploy(
      ...constructorArgs,
      await cappedOverrides(chainIo, () => signer.estimateGas({ data: creation.data })),
    );
    await contract.waitForDeployment();
    const tokenAddress = await contract.getAddress();
    await chainIo.waitForReceipt(
      await contract.mint(
        addresses.depository,
        supply,
        await cappedOverrides(chainIo, () => contract.mint.estimateGas(addresses.depository, supply)),
      ),
      `erc20.mint-to-depository.${token.symbol}`,
    );
    await chainIo.waitForReceipt(
      await contract.approve(
        addresses.depository,
        TOKEN_REGISTRATION_AMOUNT,
        await cappedOverrides(chainIo, () => contract.approve.estimateGas(addresses.depository, TOKEN_REGISTRATION_AMOUNT)),
      ),
      `erc20.approve.${token.symbol}`,
    );
    const listing = {
      entity: ethers.ZeroHash,
      contractAddress: tokenAddress,
      externalTokenId: 0,
      tokenType: 0,
      internalTokenId: 0,
      amount: TOKEN_REGISTRATION_AMOUNT,
    };
    const registration = await depository.adminRegisterExternalToken(
      listing,
      await cappedOverrides(chainIo, () => depository.adminRegisterExternalToken.estimateGas(listing)),
    );
    await chainIo.waitForReceipt(registration, `depository.externalTokenToReserve.${token.symbol}`);
    const tokenId = (await depository.getTokensLength()) - 1n;
    const expectedTokenId = BigInt(index + 1);
    if (tokenId !== expectedTokenId) {
      throw new Error(`JADAPTER_BOOTSTRAP_TOKEN_ID_MISMATCH:${token.symbol}:expected=${expectedTokenId}:actual=${tokenId}`);
    }
  }
  return tokens.map(token => token.symbol);
};

export const createRpcContractStack = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  chainIo: RpcChainIo,
  options?: {
    onInitialLatestHeader?: (raw: unknown, fetchedAt: number) => void;
    onChainIdVerified?: (chainId: number) => void;
    onBeforeDeploy?: () => void;
  },
): Promise<RpcContractStack> => {
  const addresses = readRpcReplicaAddresses(config);
  const state: RpcContractStackState = {
    deployed: false,
    bindingVerified: false,
    entityRegistryDeploymentBlock: Number(config.fromReplica?.entityRegistryDeploymentBlock ?? 0),
  };
  await attachRpcReplicaContracts(config, provider, signer, addresses, state, options);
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
    rpcLog.info('contracts.connected', { chainId: config.chainId, ...addresses });
  }
  const deploy = async (): Promise<void> => {
    options?.onBeforeDeploy?.();
    if (state.deployed) {
      await verifyBinding('rpc_reuse_existing');
      rpcLog.info('contracts.reuse_existing', { chainId: config.chainId });
      return;
    }
    rpcLog.info('contracts.deploy.start', { chainId: config.chainId });
    const plan = await preflightStackDeployGas(config, provider, signer);
    await deployAccount(signer, addresses, state, plan);
    await deployEntityRegistry(config, signer, addresses, state, plan);
    await deployClauseEvaluator(signer, addresses, state, plan);
    await deployDepository(signer, addresses, state, plan);
    const registry = requireContract('entity_registry', state.entityRegistry);
    await chainIo.waitForReceipt(
      await registry.bindShareDepository(
        addresses.depository,
        await cappedOverrides(chainIo, () => registry.bindShareDepository.estimateGas(addresses.depository)),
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
