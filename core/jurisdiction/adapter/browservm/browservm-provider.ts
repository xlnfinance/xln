import { toEntityId } from '../../../protocol/identity';
import { storageFailure } from '../../../protocol/errors/failure-taxonomy';
import { resolveDisputeLogReferences, disputeReferenceFilter } from '../events/dispute/log-reference';
import { attachRevealedSecrets, secretRevealFilter } from '../events/dispute/revealed-secrets';
/**
 * BrowserVMProvider - In-browser EVM using @ethereumjs/vm
 * Self-contained environment with Depository.sol
 *
 * Uses ethers.js Interface for ABI encoding - same pattern as the RPC adapter path
 * This ensures browserVM calls are identical to real blockchain calls.
 *
 * @license AGPL-3.0
 * Copyright (C) 2025 XLN Finance
 */

import { createVM, runTx } from '@ethereumjs/vm';
import { createBlock, type Block } from '@ethereumjs/block';
import { createLegacyTx, createTxFromRLP } from '@ethereumjs/tx';
import {
  createAddressFromPrivateKey,
  createAddressFromString,
  hexToBytes,
  createAccount,
  bytesToHex,
  type Address,
} from '@ethereumjs/util';
import { createCustomCommon, Mainnet } from '@ethereumjs/common';
import { ethers } from 'ethers';
import {
  Court__factory,
  EntityRegistry__factory,
  EntityRegistryOps__factory,
  HankoVerifier__factory,
  ClauseEvaluator__factory,
  ERC20Mock__factory,
  Depository__factory,
  DepositoryOps__factory,
  HashLadderRegistry__factory,
} from '../../../../jurisdictions/typechain-types/index';
import { safeStringify } from '../../../protocol/serialization/index.js';
import { decodeInt512, decodeUint512, decodeUint768 } from '../../../protocol/crypto/abi-money';
import { toUnixMs, unixMsToUnixSFloor } from '../../../protocol/units';
import { createStructuredLogger } from '../../../support/logger';
import { isLeftEntity } from '../../../entity/id';
import { encodeSingleSignerBoard, hashBoard } from '../../../entity/factory';
import { requireBoundaryUint } from '../../../protocol/boundary-validation';
import type { EntityRegistryActionIntent } from '../../../types/entity-registry-actions';
import {
  assertEntityRegistryActionIntent,
  assertEntityRegistryActionResolutionReceipt,
} from '../../../entity/entity-registry-action';
import { batchAddSettlement, computeBatchHankoHash, createEmptyBatch, decodeJBatch, summarizeBatch } from '../../machine/batch';
import { buildExternalTokenToReserveBatch, computeAccountKey } from '../events/contract-codec';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../hanko/batch';
import { assertChainHankoShape, chainHankoTargetEntityId } from '../../../hanko/short';
import {
  encodeSingleSignerFoundationBoardPayload,
  hashCooperativeUpdateHankoPayload,
} from '../../../hanko/onchain-domain';
import { TOKEN_REGISTRATION_AMOUNT, defaultTokensForJurisdiction, getDefaultTokenSupply } from '../../machine/config/default-tokens';
import { buildNonFungibleTokenInfo } from '../registry/token-metadata';
import { getBootstrapTokenAmountBySymbol } from '../../machine/config/bootstrap-economy';
import {
  decodeBrowserVmEvents,
  toBrowserVmReceiptLogs,
  type BrowserVmEventCarrier,
  type EthereumLog,
} from './browservm-events';
import type { JEvent, JTokenInfo } from '../types';
import {
  computeCanonicalReceiptsRoot,
  createCanonicalReceiptProofs,
  type AuthenticatedRpcLog,
  type CanonicalRpcReceipt,
} from '../../machine/receipt-codec';
import {
  BROWSERVM_CONTRACT_VERSION,
  decodeBrowserVmStateRoot,
  normalizeBrowserVmAddress,
  restoreBrowserVmTrieData,
  serializeBrowserVmTrieData,
  type BrowserVmChainCheckpoint,
  type BrowserVmSerializedState,
  type BrowserVmStoredReceipt,
} from './browservm-state';

export type { BrowserVmChainCheckpoint } from './browservm-state';

const browserVmLog = createStructuredLogger('jadapter.browservm');

const BLOCK_GAS_LIMIT = 200_000_000n; // Simnet headroom for large deploys/batches
// BrowserVM shares the local-dev chain id with Anvil, so deploying from nonce
// zero would reproduce Anvil's contract addresses and create an ambiguous
// (chainId, Depository) watcher domain when both stacks are imported.
const BROWSERVM_DEPLOYMENT_NONCE = 1_024n;
const MAX_BROWSER_VM_DEBT_QUEUE_READS = 100_000;

const requireBrowserVmChainId = (value: unknown, code: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`${code}:${String(value)}`);
  }
  return Number(value);
};

type EthereumVm = Awaited<ReturnType<typeof createVM>>;
type EthereumCommon = ReturnType<typeof createCustomCommon>;
type ContractArtifact = { abi: ethers.InterfaceAbi; bytecode: string };
type BrowserVmRunTxResult = Awaited<ReturnType<typeof runTx>>;
type BrowserVmTx = Parameters<typeof runTx>[1]['tx'];
type ValidatedBrowserVmChainCheckpoint = {
  blockHashes: Map<number, string>;
  blockReceiptRoots: Map<number, string>;
  txReceipts: Map<string, BrowserVmStoredReceipt>;
};

const normalizeCheckpointHash = (value: unknown, code: string): string => {
  const normalized = String(value ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) throw new Error(`${code}:${String(value)}`);
  return normalized;
};

const checkpointBlockHashes = (checkpoint: BrowserVmChainCheckpoint): Map<number, string> => {
  if (!Array.isArray(checkpoint.blockHashes)) throw new Error('BROWSERVM_CHECKPOINT_BLOCK_HASHES_MISSING');
  const hashes = new Map<number, string>();
  for (const [height, rawHash] of checkpoint.blockHashes) {
    if (!Number.isSafeInteger(height) || height < 1 || height > checkpoint.blockHeight || hashes.has(height)) {
      throw new Error(`BROWSERVM_CHECKPOINT_BLOCK_HEIGHT_INVALID:${String(height)}`);
    }
    hashes.set(height, normalizeCheckpointHash(rawHash, 'BROWSERVM_CHECKPOINT_BLOCK_HASH_INVALID'));
  }
  if (hashes.size !== checkpoint.blockHeight) {
    throw new Error(`BROWSERVM_CHECKPOINT_BLOCK_HASH_GAP:${hashes.size}:${checkpoint.blockHeight}`);
  }
  return hashes;
};

const checkpointReceiptRoots = (checkpoint: BrowserVmChainCheckpoint): Map<number, string> => {
  if (!Array.isArray(checkpoint.blockReceiptRoots)) {
    throw new Error('BROWSERVM_CHECKPOINT_RECEIPT_ROOTS_MISSING');
  }
  const roots = new Map<number, string>();
  for (const [height, rawRoot] of checkpoint.blockReceiptRoots) {
    if (!Number.isSafeInteger(height) || height < 1 || height > checkpoint.blockHeight || roots.has(height)) {
      throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_ROOT_HEIGHT_INVALID:${String(height)}`);
    }
    roots.set(height, normalizeCheckpointHash(rawRoot, 'BROWSERVM_CHECKPOINT_RECEIPT_ROOT_INVALID'));
  }
  return roots;
};

const checkpointReceipts = (
  checkpoint: BrowserVmChainCheckpoint,
  blockHashes: ReadonlyMap<number, string>,
): Map<string, BrowserVmStoredReceipt> => {
  if (!Array.isArray(checkpoint.txReceipts)) throw new Error('BROWSERVM_CHECKPOINT_RECEIPTS_MISSING');
  const receipts = new Map<string, BrowserVmStoredReceipt>();
  for (const [rawKey, rawReceipt] of checkpoint.txReceipts) {
    const key = normalizeCheckpointHash(rawKey, 'BROWSERVM_CHECKPOINT_RECEIPT_KEY_INVALID');
    if (receipts.has(key)) throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_DUPLICATE:${key}`);
    if (!rawReceipt || typeof rawReceipt !== 'object') {
      throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_INVALID:${key}`);
    }
    const transactionHash = normalizeCheckpointHash(
      rawReceipt.transactionHash,
      'BROWSERVM_CHECKPOINT_RECEIPT_TRANSACTION_HASH_INVALID',
    );
    if (transactionHash !== key) throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_KEY_MISMATCH:${key}`);
    if (!ethers.isHexString(rawReceipt.data)) {
      throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_CALLDATA_INVALID:${key}`);
    }
    if (!Number.isSafeInteger(rawReceipt.blockNumber) || rawReceipt.blockNumber < 1) {
      throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_BLOCK_INVALID:${key}`);
    }
    const blockHash = normalizeCheckpointHash(
      rawReceipt.blockHash,
      'BROWSERVM_CHECKPOINT_RECEIPT_BLOCK_HASH_INVALID',
    );
    if (blockHashes.get(rawReceipt.blockNumber) !== blockHash) {
      throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_BLOCK_HASH_MISMATCH:${key}`);
    }
    if (!Array.isArray(rawReceipt.logs)) throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_LOGS_INVALID:${key}`);
    const logs = rawReceipt.logs.map((log, logIndex) => {
      if (
        log.blockNumber !== rawReceipt.blockNumber ||
        String(log.transactionHash).toLowerCase() !== key ||
        log.logIndex !== logIndex
      ) {
        throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_LOG_METADATA_INVALID:${key}:${logIndex}`);
      }
      return { ...log, transactionHash: key, topics: [...log.topics] };
    });
    receipts.set(key, { ...rawReceipt, transactionHash: key, blockHash, logs });
  }
  return receipts;
};

const assertCheckpointReceiptRoots = async (
  receipts: ReadonlyMap<string, BrowserVmStoredReceipt>,
  roots: ReadonlyMap<number, string>,
): Promise<void> => {
  const receiptsByBlock = new Map<number, BrowserVmStoredReceipt[]>();
  for (const receipt of receipts.values()) {
    const entries = receiptsByBlock.get(receipt.blockNumber) ?? [];
    entries.push(receipt);
    receiptsByBlock.set(receipt.blockNumber, entries);
  }
  for (const [height, entries] of receiptsByBlock) {
    const committed = roots.get(height);
    if (!committed) throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_ROOT_MISSING:${height}`);
    const computed = await computeCanonicalReceiptsRoot(entries);
    if (computed !== committed) {
      throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_ROOT_MISMATCH:${height}:${committed}:${computed}`);
    }
  }
  for (const height of roots.keys()) {
    if (!receiptsByBlock.has(height)) throw new Error(`BROWSERVM_CHECKPOINT_RECEIPT_ROOT_ORPHAN:${height}`);
  }
};

export class BrowserVMProvider {
  private vm!: EthereumVm;
  private common!: EthereumCommon;
  private configuredChainId = 31_337;
  private accountAddress: Address | null = null;
  private depositoryAddress: Address | null = null;
  private entityRegistryAddress: Address | null = null;
  private hankoVerifierAddress: Address | null = null;
  private entityRegistryOpsAddress: Address | null = null;
  private entityRegistryDeploymentBlock = 0;
  private clauseEvaluatorAddress: Address | null = null;
  private depositoryOpsAddress: Address | null = null;
  private hashLadderRegistryAddress: Address | null = null;
  private deployerPrivKey: Uint8Array;
  private deployerAddress: Address;
  private nonce = 0n;
  private accountArtifact: ContractArtifact | null = null;
  private depositoryArtifact: ContractArtifact | null = null;
  private entityRegistryArtifact: ContractArtifact | null = null;
  private hankoVerifierArtifact: ContractArtifact | null = null;
  private clauseEvaluatorArtifact: ContractArtifact | null = null;
  private erc20Artifact: ContractArtifact | null = null;
  private depositoryInterface: ethers.Interface | null = null;
  private entityRegistryInterface: ethers.Interface | null = null;
  private accountInterface: ethers.Interface | null = null;
  private erc20Interface: ethers.Interface | null = null;
  private tokenRegistry: Map<string, JTokenInfo> = new Map();
  private fundedAddresses: Set<string> = new Set();
  private initialized = false;
  private quietLogs = false;
  private blockHeight = 0; // Track J-Machine block height
  private blockHash = '0x0000000000000000000000000000000000000000000000000000000000000000'; // Current block hash
  private blockHashes = new Map<number, string>();
  private blockReceiptRoots = new Map<number, string>();
  private blockTimestamp = 0; // Deterministic block timestamp (set by runtime)
  private activeBlock: Block | null = null;
  private activeBlockGasUsed = 0n;
  // ─────────────────────────────────────────────────────────────────────────────
  // Event callbacks receive BATCHES of events (all events from one tx/block)
  // This matches real blockchain behavior where events are grouped by block
  // ─────────────────────────────────────────────────────────────────────────────
  private eventCallbacks: Set<(events: JEvent[]) => void | Promise<void>> = new Set();

  // Transaction receipts for ethers compatibility
  private txReceipts = new Map<string, BrowserVmStoredReceipt>();
  private vmOperationTail: Promise<void> = Promise.resolve();

  constructor() {
    // Hardhat default account #0
    this.deployerPrivKey = hexToBytes('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    this.deployerAddress = createAddressFromPrivateKey(this.deployerPrivKey);
  }

  setQuietLogs(quiet: boolean): void {
    this.quietLogs = quiet;
  }

  private requireValue<T>(value: T | null | undefined, message: string): T {
    if (value === null || value === undefined) throw new Error(message);
    return value;
  }

  private requireDepository(): Readonly<{ address: Address; iface: ethers.Interface }> {
    return {
      address: this.requireValue(this.depositoryAddress, 'Depository not deployed'),
      iface: this.requireValue(this.depositoryInterface, 'Depository not deployed'),
    };
  }

  private requireErc20Interface(): ethers.Interface {
    return this.requireValue(this.erc20Interface, 'ERC20 interface not initialized');
  }

  private log(...args: unknown[]): void {
    if (!this.quietLogs) {
      console.log(...args);
    }
  }

  async runExclusiveVmOperation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.vmOperationTail;
    let release!: () => void;
    this.vmOperationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /** Initialize VM and deploy contracts */
  async init(options?: { chainId?: number }): Promise<void> {
    const requestedChainId = requireBrowserVmChainId(
      options?.chainId ?? this.configuredChainId,
      'BROWSERVM_CHAIN_ID_INVALID',
    );
    if (this.initialized) {
      if (requestedChainId !== this.configuredChainId) {
        throw new Error(
          `BROWSERVM_CHAIN_ID_REINITIALIZATION_MISMATCH:${requestedChainId}:${this.configuredChainId}`,
        );
      }
      console.log('[BrowserVM] Already initialized, skipping');
      return;
    }
    this.configuredChainId = requestedChainId;

    // Canonical ABI/bytecode source: typechain factories (keeps BrowserVM in sync with RPC adapter).
    this.accountArtifact = { abi: Court__factory.abi, bytecode: Court__factory.bytecode };
    this.depositoryArtifact = { abi: Depository__factory.abi, bytecode: Depository__factory.bytecode };
    this.entityRegistryArtifact = { abi: EntityRegistry__factory.abi, bytecode: EntityRegistry__factory.bytecode };
    this.hankoVerifierArtifact = { abi: HankoVerifier__factory.abi, bytecode: HankoVerifier__factory.bytecode };
    this.clauseEvaluatorArtifact = { abi: ClauseEvaluator__factory.abi, bytecode: ClauseEvaluator__factory.bytecode };
    this.erc20Artifact = { abi: ERC20Mock__factory.abi, bytecode: ERC20Mock__factory.bytecode };
    console.log('[BrowserVM] Loaded artifacts from typechain factories');

    // Create ethers Interfaces for ABI encoding
    this.depositoryInterface = new ethers.Interface(this.depositoryArtifact.abi);
    this.entityRegistryInterface = new ethers.Interface(this.entityRegistryArtifact.abi);
    this.accountInterface = new ethers.Interface(this.accountArtifact.abi);
    this.erc20Interface = new ethers.Interface(this.erc20Artifact.abi);
    console.log('[BrowserVM] Loaded all contract artifacts (including Account library and ClauseEvaluator)');

    const common = createCustomCommon({ chainId: this.configuredChainId }, Mainnet);
    this.vm = await createVM({ common });
    this.common = common;

    // Fund deployer
    const deployerAccount = createAccount({
      nonce: BROWSERVM_DEPLOYMENT_NONCE,
      balance: 10000000000000000000000n, // 10000 ETH
    });
    await this.vm.stateManager.putAccount(this.deployerAddress, deployerAccount);
    console.log(`[BrowserVM] Deployer funded: ${this.deployerAddress.toString()}`);

    // Deploy contracts in dependency order.
    await this.deployAccount();
    await this.deployHankoVerifier();
    await this.deployEntityRegistryOps();
    await this.deployEntityRegistry();
    await this.deployClauseEvaluator();
    await this.deployDepositoryOps();
    await this.deployHashLadderRegistry();
    await this.deployDepository();
    await this.bindShareDepository();
    await this.deployDefaultTokens();

    this.initialized = true;
    console.log('[BrowserVM] All contracts deployed successfully');
  }

  /** Reset VM to fresh state - recreates VM and redeploys contracts */
  async reset(): Promise<void> {
    console.log('[BrowserVM] Resetting to fresh state...');
    this.initialized = false;
    this.accountAddress = null;
    this.depositoryAddress = null;
    this.entityRegistryAddress = null;
    this.hankoVerifierAddress = null;
    this.entityRegistryOpsAddress = null;
    this.entityRegistryDeploymentBlock = 0;
    this.clauseEvaluatorAddress = null;
    this.depositoryOpsAddress = null;
    this.hashLadderRegistryAddress = null;
    this.nonce = 0n;
    this.blockHeight = 0;
    this.blockHash = '0x0000000000000000000000000000000000000000000000000000000000000000';
    this.blockTimestamp = 0;
    this.blockHashes.clear();
    this.blockReceiptRoots.clear();
    this.txReceipts.clear();
    this.activeBlock = null;
    this.activeBlockGasUsed = 0n;
    this.tokenRegistry.clear();
    this.fundedAddresses.clear();
    await this.init({ chainId: this.configuredChainId });
    console.log('[BrowserVM] Reset complete - fresh contracts deployed');
  }

  /** Deploy Account library */
  private async deployAccount(): Promise<void> {
    console.log('[BrowserVM] Deploying Account library...');
    const artifact = this.requireValue(this.accountArtifact, 'Account artifact not loaded');
    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 100000000n,
        gasPrice: 10n,
        data: artifact.bytecode as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      browserVmLog.error('deploy.account_failed', {
        error: String(result.execResult.exceptionError),
      });
      throw new Error(`Account deployment failed: ${result.execResult.exceptionError}`);
    }

    const createdAddress = this.requireValue(result.createdAddress, 'Account deployment did not return an address');
    this.accountAddress = createdAddress;
    console.log(`[BrowserVM] Account library deployed at: ${createdAddress.toString()}`);
  }

  /** Deploy Depository with its three linked libraries and immutable transformer. */
  private async deployDepository(): Promise<void> {
    console.log('[BrowserVM] Deploying Depository with canonical linked libraries...');

    if (!this.accountAddress) {
      throw new Error('Account library must be deployed first');
    }
    if (!this.entityRegistryAddress) {
      throw new Error('EntityRegistry must be deployed before Depository');
    }
    if (!this.clauseEvaluatorAddress || !this.depositoryOpsAddress || !this.hashLadderRegistryAddress) {
      throw new Error('Depository dependencies must be deployed first');
    }
    const linkedBytecode = Depository__factory.linkBytecode({
      'project/solidity/Court.sol:Court': this.accountAddress.toString(),
      'project/solidity/DepositoryOps.sol:DepositoryOps': this.depositoryOpsAddress.toString(),
      'project/solidity/HashLadderRegistry.sol:HashLadderRegistry': this.hashLadderRegistryAddress.toString(),
    });
    const constructorArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address'],
      [this.entityRegistryAddress.toString(), this.clauseEvaluatorAddress.toString()]
    );
    const deployData = linkedBytecode + constructorArgs.slice(2); // Remove 0x from args

    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 100000000n,
        gasPrice: 10n,
        data: deployData as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      browserVmLog.error('deploy.depository_failed', {
        error: String(result.execResult.exceptionError),
      });
      throw new Error(`Depository deployment failed: ${result.execResult.exceptionError}`);
    }

    const createdAddress = this.requireValue(result.createdAddress, 'Depository deployment did not return an address');
    this.depositoryAddress = createdAddress;
    console.log(`[BrowserVM] Depository deployed at: ${createdAddress.toString()}`);
    console.log(`[BrowserVM] Gas used: ${result.totalGasSpent}`);

    // Verify code exists
    const code = await this.vm.stateManager.getCode(createdAddress);
    if (code.length === 0) {
      throw new Error('Depository deployment failed - no code at address');
    }
  }

  private async bindShareDepository(): Promise<void> {
    if (!this.entityRegistryAddress || !this.depositoryAddress || !this.entityRegistryInterface) {
      throw new Error('Share Depository binding requires both deployed contracts');
    }
    const entityRegistryAddress = this.entityRegistryAddress;
    const callData = this.entityRegistryInterface.encodeFunctionData(
      'bindShareDepository',
      [this.depositoryAddress.toString()],
    );
    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: entityRegistryAddress,
        gasLimit: 1_000_000n,
        gasPrice: 10n,
        data: callData as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError) {
      throw new Error(`Share Depository binding failed: ${result.execResult.exceptionError}`);
    }
  }

  /** Deploy EntityRegistry contract */
  private async deployEntityRegistry(): Promise<void> {
    console.log('[BrowserVM] Deploying EntityRegistry...');
    if (!this.hankoVerifierAddress || !this.entityRegistryOpsAddress) {
      throw new Error('HankoVerifier and EntityRegistryOps libraries must be deployed before EntityRegistry');
    }
    const linkedBytecode = EntityRegistry__factory.linkBytecode({
      'project/solidity/HankoVerifier.sol:HankoVerifier': this.hankoVerifierAddress.toString(),
      'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': this.entityRegistryOpsAddress.toString(),
    });
    const deployerAddress = this.deployerAddress.toString();
    const constructorArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'bytes'],
      [deployerAddress, encodeSingleSignerFoundationBoardPayload(deployerAddress)],
    );
    const deployData = `${linkedBytecode}${constructorArgs.slice(2)}`;

    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 100000000n,
        gasPrice: 10n,
        data: deployData as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      browserVmLog.error('deploy.entity_registry_failed', {
        error: String(result.execResult.exceptionError),
      });
      throw new Error(`EntityRegistry deployment failed: ${result.execResult.exceptionError}`);
    }

    const createdRegistry = this.requireValue(result.createdAddress, 'EntityRegistry deployment did not return an address');
    this.entityRegistryAddress = createdRegistry;
    this.entityRegistryDeploymentBlock = Number(this.getBlockNumber());
    console.log(`[BrowserVM] EntityRegistry deployed at: ${createdRegistry.toString()}`);
  }

  /** Deploy the bounded Hanko verification library linked by EntityRegistry. */
  private async deployHankoVerifier(): Promise<void> {
    console.log('[BrowserVM] Deploying HankoVerifier library...');
    const hankoArtifact = this.requireValue(this.hankoVerifierArtifact, 'HankoVerifier artifact not loaded');
    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 100000000n,
        gasPrice: 10n,
        data: hankoArtifact.bytecode as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError) {
      throw new Error(`HankoVerifier deployment failed: ${result.execResult.exceptionError}`);
    }
    const createdHanko = this.requireValue(result.createdAddress, 'HankoVerifier deployment did not return an address');
    this.hankoVerifierAddress = createdHanko;
    console.log(`[BrowserVM] HankoVerifier deployed at: ${createdHanko.toString()}`);
  }

  /** Deploy ClauseEvaluator contract (HTLC + Swap transformer) */
  private async deployClauseEvaluator(): Promise<void> {
    console.log('[BrowserVM] Deploying ClauseEvaluator...');
    const clauseArtifact = this.requireValue(this.clauseEvaluatorArtifact, 'ClauseEvaluator artifact not loaded');
    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 100000000n,
        gasPrice: 10n,
        data: clauseArtifact.bytecode as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      browserVmLog.error('deploy.clause_evaluator_failed', {
        error: String(result.execResult.exceptionError),
      });
      throw new Error(`ClauseEvaluator deployment failed: ${result.execResult.exceptionError}`);
    }

    const createdClause = this.requireValue(result.createdAddress, 'ClauseEvaluator deployment did not return an address');
    this.clauseEvaluatorAddress = createdClause;
    console.log(`[BrowserVM] ClauseEvaluator deployed at: ${createdClause.toString()}`);

    // Update proof-builder with deployed address
  }

  private async deployLibrary(label: string, bytecode: string): Promise<Address> {
    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 100000000n,
        gasPrice: 10n,
        data: bytecode as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError || !result.createdAddress) {
      throw new Error(`${label} deployment failed: ${String(result.execResult.exceptionError)}`);
    }
    return result.createdAddress;
  }

  private async deployEntityRegistryOps(): Promise<void> {
    this.entityRegistryOpsAddress = await this.deployLibrary(
      'EntityRegistryOps',
      EntityRegistryOps__factory.bytecode,
    );
  }

  private async deployDepositoryOps(): Promise<void> {
    this.depositoryOpsAddress = await this.deployLibrary(
      'DepositoryOps',
      DepositoryOps__factory.bytecode,
    );
  }

  private async deployHashLadderRegistry(): Promise<void> {
    this.hashLadderRegistryAddress = await this.deployLibrary(
      'HashLadderRegistry',
      HashLadderRegistry__factory.bytecode,
    );
  }

  /** Get ClauseEvaluator contract address */
  getClauseEvaluatorAddress(): string {
    if (!this.clauseEvaluatorAddress) {
      throw new Error('ClauseEvaluator not deployed');
    }
    return this.clauseEvaluatorAddress.toString();
  }

  /** Token registry (symbol → metadata) */
  async getTokenRegistry(): Promise<JTokenInfo[]> {
    const length = await this.getTokensLength();
    const tokens: JTokenInfo[] = [];
    for (let tokenId = 1; tokenId < length; tokenId += 1) {
      const metadata = await this.getRegisteredTokenMetadata(tokenId);
      if (metadata.tokenType === 0) {
        const iface = this.erc20Interface;
        if (!iface) throw new Error('ERC20 artifact not loaded');
        const read = async (field: 'name' | 'symbol' | 'decimals') => {
          const result = await this.runReadOnlyCall({
            to: createAddressFromString(metadata.contractAddress), caller: this.deployerAddress,
            data: ethers.getBytes(iface.encodeFunctionData(field)), gasLimit: 100_000n,
          });
          if (result.execResult.exceptionError) throw new Error(`BROWSERVM_TOKEN_METADATA_UNAVAILABLE:${tokenId}:${field}`);
          return iface.decodeFunctionResult(field, result.execResult.returnValue)[0];
        };
        // Registry identity comes from Depository, metadata from that ERC20.
        // A token registered after boot must not depend on the default faucet list.
        const name = String(await read('name')).trim(), symbol = String(await read('symbol')).trim();
        const decimals = Number(await read('decimals'));
        if (!name || !symbol || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
          throw new Error(`BROWSERVM_TOKEN_METADATA_INVALID:${tokenId}`);
        }
        tokens.push({ tokenId, tokenType: 0, externalTokenId: metadata.externalTokenId,
          address: metadata.contractAddress, name, symbol, decimals });
        continue;
      }
      if (!this.entityRegistryAddress) throw new Error('EntityRegistry not deployed');
      tokens.push(buildNonFungibleTokenInfo({
        tokenId,
        tokenType: metadata.tokenType,
        contractAddress: metadata.contractAddress,
        externalTokenId: metadata.externalTokenId,
        entityRegistryAddress: this.entityRegistryAddress.toString(),
      }));
    }
    return tokens;
  }

  getTokenAddress(symbol: string): string | null {
    return this.tokenRegistry.get(symbol)?.address || null;
  }

  getTokenId(symbol: string): number | null {
    const tokenId = this.tokenRegistry.get(symbol)?.tokenId;
    return typeof tokenId === 'number' ? tokenId : null;
  }

  /** Faucet: fund ETH plus either one exact token target or value-normalized defaults. */
  async fundSignerWallet(address: string, amount?: bigint, tokenSymbol?: string): Promise<void> {
    if (!address) return;
    if (!this.tokenRegistry.size) {
      await this.deployDefaultTokens();
    }
    const normalized = address.toLowerCase();

    await this.ensureEthBalance(address, 1000n * 10n ** 18n);

    const normalizedSymbol = String(tokenSymbol || '').trim().toUpperCase();
    const selectedToken = normalizedSymbol ? this.tokenRegistry.get(normalizedSymbol) : undefined;
    if (normalizedSymbol && !selectedToken) throw new Error(`BROWSERVM_FAUCET_TOKEN_UNKNOWN:${normalizedSymbol}`);
    const tokens = selectedToken ? [selectedToken] : Array.from(this.tokenRegistry.values());
    for (const token of tokens) {
      const targetAmount = amount ?? getBootstrapTokenAmountBySymbol(token.symbol, token.decimals);
      const balance = await this.getErc20Balance(token.address, address);
      if (balance >= targetAmount) continue;
      const delta = targetAmount - balance;
      await this.transferErc20(this.deployerPrivKey, token.address, address, delta);
    }

    this.fundedAddresses.add(normalized);
    console.log(
      `[BrowserVM] Faucet funded ${address.slice(0, 10)}... for ${normalizedSymbol || `${tokens.length} default tokens`}`,
    );
  }

  private async deployDefaultTokens(): Promise<void> {
    if (this.tokenRegistry.size > 0) return;
    if (!this.erc20Artifact || !this.erc20Interface) {
      throw new Error('ERC20 artifact not loaded');
    }
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }

    const rawChainId = (this.common as EthereumCommon & { chainId?: () => bigint | number }).chainId?.();
    const chainId = typeof rawChainId === 'bigint' ? Number(rawChainId) : Number(rawChainId);
    for (const token of defaultTokensForJurisdiction({ chainId })) {
      const tokenSupply = getDefaultTokenSupply(token.decimals);
      const address = await this.deployErc20Token(token.name, token.symbol, token.decimals, tokenSupply);
      const tokenId = await this.registerErc20Token(address);

      // Pre-fund Depository with real ERC20 so reserveToExternalToken works.
      // mintToReserve only updates internal accounting — Depository needs actual token balance.
      const { address: depositoryAddress } = this.requireDepository();
      await this.mintErc20(address, depositoryAddress.toString(), tokenSupply);

      this.tokenRegistry.set(token.symbol, {
        address,
        name: token.name,
        symbol: token.symbol,
        decimals: token.decimals,
        tokenId,
        tokenType: 0,
        externalTokenId: 0n,
      });
      console.log(`[BrowserVM] Token registered: ${token.symbol} id=${tokenId} addr=${address.slice(0, 10)}... (depository pre-funded)`);
    }
  }

  private async deployErc20Token(name: string, symbol: string, decimals: number, supply: bigint): Promise<string> {
    const erc20Artifact = this.requireValue(this.erc20Artifact, 'ERC20 artifact not loaded');
    const abiCoder = ethers.AbiCoder.defaultAbiCoder();
    const constructorData = abiCoder.encode(
      ['string', 'string', 'uint8', 'uint256'],
      [name, symbol, decimals, supply],
    );
    const bytecode = `${erc20Artifact.bytecode}${constructorData.slice(2)}`;

    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        gasLimit: 5_000_000n,
        gasPrice: 10n,
        data: bytecode as `0x${string}`,
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      throw new Error(`ERC20 deployment failed: ${result.execResult.exceptionError}`);
    }

    return this.requireValue(result.createdAddress, 'ERC20 deployment did not return an address').toString();
  }

  private async registerErc20Token(tokenAddress: string): Promise<number> {
    const { address: depositoryAddress, iface: depositoryIface } = this.requireDepository();
    await this.approveErc20(this.deployerPrivKey, tokenAddress, depositoryAddress.toString(), TOKEN_REGISTRATION_AMOUNT);

    const callData = depositoryIface.encodeFunctionData('adminRegisterExternalToken', [{
      entity: ethers.ZeroHash,
      contractAddress: tokenAddress,
      externalTokenId: 0,
      tokenType: 0,
      internalTokenId: 0,
      amount: TOKEN_REGISTRATION_AMOUNT,
    }]);

    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: depositoryAddress,
        gasLimit: 1_000_000n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      throw new Error(`adminRegisterExternalToken failed: ${result.execResult.exceptionError}`);
    }

    const lengthCallData = depositoryIface.encodeFunctionData('getTokensLength');
    const lengthResult = await this.runReadOnlyCall({
      to: depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(lengthCallData as `0x${string}`),
      gasLimit: 100000n,
    });
    if (lengthResult.execResult.exceptionError) {
      throw new Error(`getTokensLength failed: ${lengthResult.execResult.exceptionError}`);
    }
    const decoded = depositoryIface.decodeFunctionResult(
      'getTokensLength',
      lengthResult.execResult.returnValue,
    );
    return Number(decoded[0]) - 1;
  }

  async getErc20Balance(tokenAddress: string, owner: string): Promise<bigint> {
    const erc20Iface = this.requireErc20Interface();
    const callData = erc20Iface.encodeFunctionData('balanceOf', [owner]);
    const result = await this.runReadOnlyCall({
      to: createAddressFromString(tokenAddress),
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });
    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.erc20_balance_failed', { tokenAddress, owner, error });
      throw new Error(`BROWSERVM_ERC20_BALANCE_READ_FAILED:${error}`);
    }
    const decoded = erc20Iface.decodeFunctionResult('balanceOf', result.execResult.returnValue);
    return decoded[0];
  }

  async getEthBalance(owner: string): Promise<bigint> {
    return await this.runExclusiveVmOperation(async () => {
      const account = await this.vm.stateManager.getAccount(createAddressFromString(owner));
      return account?.balance || 0n;
    });
  }

  async getErc20Allowance(tokenAddress: string, owner: string, spender: string): Promise<bigint> {
    const erc20Iface = this.requireErc20Interface();
    const callData = erc20Iface.encodeFunctionData('allowance', [owner, spender]);
    const result = await this.runReadOnlyCall({
      to: createAddressFromString(tokenAddress),
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });
    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.erc20_allowance_failed', { tokenAddress, owner, spender, error });
      throw new Error(`BROWSERVM_ERC20_ALLOWANCE_READ_FAILED:${error}`);
    }
    const decoded = erc20Iface.decodeFunctionResult('allowance', result.execResult.returnValue);
    return decoded[0];
  }

  async approveErc20(privKey: Uint8Array, tokenAddress: string, spender: string, amount: bigint): Promise<JEvent[]> {
    const callData = this.requireErc20Interface().encodeFunctionData('approve', [spender, amount]);
    await this.executeTx({
      to: tokenAddress,
      data: callData,
      gasLimit: 200000n,
    }, privKey);
    return [];
  }

  async mintErc20(tokenAddress: string, to: string, amount: bigint): Promise<string> {
    const iface = new ethers.Interface(['function mint(address to, uint256 amount)']);
    const callData = iface.encodeFunctionData('mint', [to, amount]);
    const result = await this.executeTx({
      to: tokenAddress,
      data: callData,
      gasLimit: 200000n,
    }, this.deployerPrivKey);
    return result.txHash;
  }

  async transferErc20(privKey: Uint8Array, tokenAddress: string, to: string, amount: bigint): Promise<string> {
    const callData = this.requireErc20Interface().encodeFunctionData('transfer', [to, amount]);
    const result = await this.executeTx({
      to: tokenAddress,
      data: callData,
      gasLimit: 200000n,
    }, privKey);
    return result.txHash;
  }

  async transferNative(privKey: Uint8Array, to: string, amount: bigint): Promise<string> {
    const result = await this.executeTx({
      to,
      value: amount,
      gasLimit: 21000n,
    }, privKey);
    return result.txHash;
  }

  async externalTokenToReserve(
    privKey: Uint8Array,
    entityId: string,
    tokenAddress: string,
    amount: bigint,
    options?: {
      tokenType?: number;
      externalTokenId?: bigint;
      internalTokenId?: number;
    }
  ): Promise<JEvent[]> {
    const batch = buildExternalTokenToReserveBatch({
      entityId,
      tokenAddress,
      amount,
      tokenType: options?.tokenType ?? 0,
      externalTokenId: options?.externalTokenId ?? 0n,
      internalTokenId: options?.internalTokenId ?? 0,
    });
    return this.processEntityBatch(entityId, batch, privKey, privKey);
  }

  async executeTx(
    txData: { to?: string; data?: string; gasLimit?: bigint; value?: bigint },
    privKey: Uint8Array = this.deployerPrivKey,
    options?: { emitEvents?: boolean }
  ): Promise<{ txHash: string; events?: JEvent[] }> {
    const fromAddress = createAddressFromPrivateKey(privKey);
    const toAddress = txData.to ? createAddressFromString(txData.to) : undefined;
    const { tx, result } = await this.runTxWithNonce(fromAddress, (currentNonce) => {
      const txDataObj: Parameters<typeof createLegacyTx>[0] & { to?: Address } = {
        gasLimit: txData.gasLimit ?? 1000000n,
        gasPrice: 10n,
        data: hexToBytes((txData.data || '0x') as `0x${string}`),
        nonce: currentNonce,
        value: txData.value ?? 0n,
      };
      if (toAddress) txDataObj.to = toAddress;
      return createLegacyTx(txDataObj, { common: this.common }).sign(privKey);
    });

    if (result.execResult.exceptionError) {
      const errObj = result.execResult.exceptionError;
      const errStr = errObj?.error || safeStringify(errObj);
      // Log revert events before they are discarded by the failed transaction.
      if (result.execResult.logs && result.execResult.logs.length > 0) {
        console.log('[BrowserVM] Events before revert:', result.execResult.logs.length);
        const events = decodeBrowserVmEvents(
          result.execResult.logs as EthereumLog[],
          this.eventCarriers(),
          this.blockHeight,
          this.blockHash,
          bytesToHex(tx.hash()),
        );
        for (const ev of events) {
          console.log(`   Event: ${ev.name}`, ev.args);
        }
      }
      throw new Error(`executeTx failed: ${errStr}`);
    }

    const txHash = bytesToHex(tx.hash());
    if (options?.emitEvents) {
      const events = await this.emitEvents(
        result.execResult.logs || [],
        txHash,
      );
      return { txHash, events };
    }
    return { txHash };
  }

  private canonicalReceiptsAt(blockNumber: number): CanonicalRpcReceipt[] {
    return Array.from(this.txReceipts.values())
      .filter(receipt => receipt.blockNumber === blockNumber)
      .sort((left, right) => left.transactionIndex - right.transactionIndex)
      .map(receipt => ({
        transactionHash: receipt.transactionHash,
        transactionIndex: receipt.transactionIndex,
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        type: receipt.type,
        status: receipt.status,
        cumulativeGasUsed: receipt.cumulativeGasUsed,
        logsBloom: receipt.logsBloom,
        logs: receipt.logs,
      }));
  }

  private async recordTransactionReceipt(
    rawLogs: readonly EthereumLog[],
    transactionHash: string,
    data: string,
    receipt: BrowserVmRunTxResult['receipt'],
    transactionType: number,
    metadata?: { from?: string; to?: string | null; contractAddress?: string | null; gasUsed?: bigint },
  ): Promise<void> {
    if (!transactionHash || transactionHash === '0x') {
      throw new Error('BROWSERVM_RECEIPT_TRANSACTION_HASH_MISSING');
    }
    if (this.txReceipts.has(transactionHash)) {
      throw new Error(`BROWSERVM_RECEIPT_DUPLICATE_TRANSACTION:${transactionHash}`);
    }
    if (!ethers.isHexString(data)) {
      throw new Error(`BROWSERVM_RECEIPT_CALLDATA_INVALID:${transactionHash}`);
    }
    const transactionIndex = Array.from(this.txReceipts.values())
      .filter(candidate => candidate.blockNumber === this.blockHeight).length;
    const logs = toBrowserVmReceiptLogs([...rawLogs], transactionHash, this.blockHeight);
    this.txReceipts.set(transactionHash, {
      transactionHash,
      data: data.toLowerCase(),
      blockNumber: this.blockHeight,
      blockHash: this.blockHash,
      from: metadata?.from ?? this.deployerAddress.toString(),
      to: metadata?.to ?? logs[0]?.address ?? null,
      contractAddress: metadata?.contractAddress ?? null,
      status: 'status' in receipt ? receipt.status : 1,
      type: transactionType,
      transactionIndex,
      gasUsed: (metadata?.gasUsed ?? receipt.cumulativeBlockGasUsed).toString(),
      cumulativeGasUsed: receipt.cumulativeBlockGasUsed.toString(),
      logsBloom: bytesToHex(receipt.bitvector),
      logs,
    });
    this.blockReceiptRoots.set(
      this.blockHeight,
      await computeCanonicalReceiptsRoot(this.canonicalReceiptsAt(this.blockHeight)),
    );
  }

  /**
   * Broadcast semantics of a real chain: a reverted tx is still mined (its
   * status-0 receipt is recorded and the nonce consumed), so the hash is
   * returned and the receipt carries the failure. Throwing here sent BrowserVM
   * callers down an error branch production never takes.
   */
  async executeSignedTx(serializedTx: string): Promise<string> {
    const raw = hexToBytes(serializedTx as `0x${string}`);
    const tx = createTxFromRLP(raw, { common: this.common });
    await this.runTxInBlock(tx);
    return bytesToHex(tx.hash());
  }

  private async ensureEthBalance(address: string, minBalance: bigint): Promise<void> {
    await this.runExclusiveVmOperation(async () => {
      const addr = createAddressFromString(address);
      const account = await this.vm.stateManager.getAccount(addr);
      const balance = account?.balance || 0n;
      if (balance >= minBalance) return;
      const updated = account || createAccount({ nonce: 0n, balance: minBalance });
      updated.balance = minBalance;
      await this.vm.stateManager.putAccount(addr, updated);
    });
  }

  /** Get entity reserves for a token */
  async getReserves(entityId: string, tokenId: number): Promise<bigint> {
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }

    // Use ethers Interface for ABI encoding (same as mainnet)
    const callData = this.depositoryInterface.encodeFunctionData('_reserves', [entityId, tokenId]);

    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });

    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.reserves_failed', { entityId, tokenId, error });
      throw new Error(`BROWSERVM_GET_RESERVES_FAILED:${error}`);
    }

    const returnData = result.execResult.returnValue;
    if (!returnData || returnData.length === 0) {
      browserVmLog.error('read.reserves_empty', { entityId, tokenId });
      throw new Error('BROWSERVM_GET_RESERVES_EMPTY');
    }

    // Decode return value using ethers Interface
    const decoded = this.depositoryInterface.decodeFunctionResult('_reserves', returnData);
    return decoded[0];
  }

  /** Get total number of tokens */
  async getTokensLength(): Promise<number> {
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }

    // Use ethers Interface for ABI encoding (same as mainnet)
    const callData = this.depositoryInterface.encodeFunctionData('getTokensLength', []);

    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });

    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.tokens_length_failed', { error });
      throw new Error(`BROWSERVM_GET_TOKENS_LENGTH_FAILED:${error}`);
    }

    const returnData = result.execResult.returnValue;
    if (returnData.length === 0) {
      browserVmLog.error('read.tokens_length_empty');
      throw new Error('BROWSERVM_GET_TOKENS_LENGTH_EMPTY');
    }

    const decoded = this.depositoryInterface.decodeFunctionResult('getTokensLength', returnData);
    return Number(decoded[0]);
  }

  private async getRegisteredTokenMetadata(tokenId: number): Promise<{
    contractAddress: string;
    externalTokenId: bigint;
    tokenType: number;
  }> {
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }
    const callData = this.depositoryInterface.encodeFunctionData('_tokens', [tokenId]);
    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });
    if (result.execResult.exceptionError || result.execResult.returnValue.length === 0) {
      throw new Error(`BROWSERVM_TOKEN_METADATA_READ_FAILED:${tokenId}`);
    }
    const decoded = this.depositoryInterface.decodeFunctionResult('_tokens', result.execResult.returnValue);
    return {
      contractAddress: String(decoded[0]),
      externalTokenId: BigInt(decoded[1]),
      tokenType: Number(decoded[2]),
    };
  }

  /** Debug: Fund entity reserves (uses admin mintToReserve) - emits ReserveUpdated event */
  async debugFundReserves(entityId: string, tokenId: number, amount: bigint): Promise<JEvent[]> {
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }

    // Use ethers Interface for ABI encoding (same as mainnet)
    // mintToReserve is the onlyAdmin function in Depository.sol
    const { address: depositoryAddress, iface: depositoryIface } = this.requireDepository();
    const callData = depositoryIface.encodeFunctionData('mintToReserve', [entityId, tokenId, amount]);

    const { tx, result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: depositoryAddress,
        gasLimit: 1000000n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      throw new Error(`mintToReserve failed: ${result.execResult.exceptionError}`);
    }

    console.log(`[BrowserVM] Funded ${entityId.slice(0, 10)}... with ${amount} of token ${tokenId}`);
    console.log(`[BrowserVM] debugFundReserves: logs=${result.execResult.logs?.length || 0}`);

    // Emit events to j-watcher subscribers
    return await this.emitEvents(
      result.execResult.logs || [],
      bytesToHex(tx.hash()),
    );
  }

  /** Get contract address */
  getAccountAddress(): string {
    return this.accountAddress?.toString() || '0x0';
  }

  getDepositoryAddress(): string {
    return this.depositoryAddress?.toString() || '0x0';
  }

  getEntityRegistryAddress(): string {
    return this.entityRegistryAddress?.toString() || '0x0';
  }

  /** Get all deployed contract addresses */
  getDeployedContracts(): { account: string; depository: string; entityRegistry: string } {
    return {
      account: this.getAccountAddress(),
      depository: this.getDepositoryAddress(),
      entityRegistry: this.getEntityRegistryAddress(),
    };
  }

  /** Get collateral for an account */
  async getCollateral(entityId: string, counterpartyId: string, tokenId: number): Promise<{ collateral: bigint; ondelta: bigint }> {
    if (!this.depositoryAddress || !this.depositoryInterface) throw new Error('Depository not deployed');

    const accountKey = computeAccountKey(entityId, counterpartyId);

    const callData = this.depositoryInterface.encodeFunctionData('_collaterals', [accountKey, tokenId]);

    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });

    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.collateral_failed', { entityId, counterpartyId, tokenId, error });
      throw new Error(`BROWSERVM_COLLATERAL_READ_FAILED:${error}`);
    }
    const returnData = result.execResult.returnValue;
    if (!returnData || returnData.length === 0) {
      browserVmLog.error('read.collateral_empty', { entityId, counterpartyId, tokenId });
      throw new Error('BROWSERVM_COLLATERAL_READ_EMPTY');
    }

    // Custody remains uint256; cumulative allocation is the signed two-word tuple.
    const decoded = this.depositoryInterface.decodeFunctionResult('_collaterals', returnData);
    return { collateral: BigInt(decoded[0]), ondelta: decodeInt512(decoded[1]) };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SIGNATURE GENERATION FOR HANKO-COMPATIBLE OPERATIONS
  // ═══════════════════════════════════════════════════════════════════════════

  // Cache of entity wallets (entityId -> wallet)
  private entityWallets: Map<string, ethers.Wallet> = new Map();

  /**
   * Create a deterministic entityId from a seed (name/number).
   * Returns a padded wallet address for local testing.
   *
   * NOTE: Hanko verification expects entityId to be a board hash or a numbered entity ID.
   */
  createEntityId(seed: string | number): string {
    const seedStr = typeof seed === 'number' ? `entity_${seed}` : seed;
    const privateKey = ethers.keccak256(ethers.toUtf8Bytes(seedStr));
    const wallet = new ethers.Wallet(privateKey);

    // Pad address to bytes32 (left-pad with zeros)
    const entityId = '0x' + wallet.address.slice(2).toLowerCase().padStart(64, '0');

    // Cache the wallet for later signing
    this.entityWallets.set(entityId.toLowerCase(), wallet);

    return entityId;
  }

  /** Get an explicitly registered wallet for an Entity. */
  getEntityWallet(entityId: string): ethers.Wallet {
    const normalized = entityId.toLowerCase();

    // Check cache first
    const cached = this.entityWallets.get(normalized);
    if (cached) return cached;

    // Try to extract address from entityId and find matching wallet
    // entityId format: 0x000...000<address>
    const addressPart = '0x' + normalized.slice(-40);

    // Check if we have a wallet for this address
    for (const [, wallet] of this.entityWallets) {
      if (wallet.address.toLowerCase() === addressPart.toLowerCase()) {
        this.entityWallets.set(normalized, wallet);
        return wallet;
      }
    }

    throw new Error(
      `BrowserVM missing wallet for entity ${entityId.slice(0, 20)}... ` +
      `(registerEntityWallet must bind an RuntimeReplica-derived key explicitly)`
    );
  }

  private getSigningWallet(entityId: string): ethers.Wallet {
    const normalized = entityId.toLowerCase();
    const cached = this.entityWallets.get(normalized);
    if (cached) return cached;

    throw new Error(
      `Cannot sign: no explicitly registered wallet for entity ${entityId.slice(0, 20)}...`,
    );
  }

  /**
   * Register an existing wallet for an entityId.
   * Use when entityId was created externally but you have the key.
   */
  registerEntityWallet(entityId: string, privateKey: string): void {
    const wallet = new ethers.Wallet(privateKey);
    const normalizedEntityId = entityId.toLowerCase();
    const existing = this.entityWallets.get(normalizedEntityId);
    if (existing) {
      if (existing.address.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new Error(
          `BROWSERVM_ENTITY_WALLET_CONFLICT:${normalizedEntityId}:` +
          `${existing.address.toLowerCase()}:${wallet.address.toLowerCase()}`,
        );
      }
      return;
    }
    this.entityWallets.set(normalizedEntityId, wallet);
  }

  /**
   * Sign a settlement message (CooperativeUpdate).
   * The COUNTERPARTY must sign, not the initiator.
   *
   * Uses Hanko signature format for entity-level verification.
   */
  async signSettlement(
    initiatorEntityId: string,
    counterpartyEntityId: string,
    diffs: Array<{
      tokenId: number;
      leftDiff: bigint;
      rightDiff: bigint;
      collateralDiff: bigint;
      ondeltaDiff: bigint;
    }>,
    forgiveDebts: Array<{ leftIsDebtor: boolean; tokenId: number; debtIndex: number; createdSeq: bigint }> = []
  ): Promise<string> {
    // Get current nonce from chain
    const accountInfo = await this.getAccountInfo(initiatorEntityId, counterpartyEntityId);
    const jNonce = accountInfo.nonce + 1n;

    // Determine canonical left/right order
    const isLeft = isLeftEntity(initiatorEntityId, counterpartyEntityId);
    const leftEntity = isLeft ? initiatorEntityId : counterpartyEntityId;
    const rightEntity = isLeft ? counterpartyEntityId : initiatorEntityId;
    const accountKey = computeAccountKey(leftEntity, rightEntity);
    if (!this.depositoryAddress) throw new Error('Depository not deployed');

    const hash = hashCooperativeUpdateHankoPayload(
      { chainId: this.getChainId(), depositoryAddress: this.depositoryAddress.toString() },
      accountKey,
      jNonce,
      diffs,
      forgiveDebts,
    );
    console.log(`[BrowserVM] signSettlement:`);
    console.log(`  hash: ${hash}`);
    console.log(`  accountKey: ${accountKey} (${(accountKey.length - 2) / 2} bytes)`);
    console.log(`  nonce: ${jNonce}`);
    console.log(`  diffs: ${safeStringify(diffs.map(d => ({ tokenId: d.tokenId, leftDiff: d.leftDiff.toString(), rightDiff: d.rightDiff.toString(), collateralDiff: d.collateralDiff.toString(), ondeltaDiff: d.ondeltaDiff.toString() })))}`);

    const counterpartyWallet = this.getSigningWallet(counterpartyEntityId);
    const hankoEncoded = buildSingleSignerHanko(counterpartyEntityId, hash, counterpartyWallet.privateKey);
    console.log(`[BrowserVM] Built Hanko signature for entity ${counterpartyEntityId.slice(0, 10)}... (signer=${counterpartyWallet.address.slice(0, 10)}...)`);
    return hankoEncoded;
  }

  // ═══════════════════════════════════════════════════════════════════════════

  /** Get on-chain account info (nonce, disputeHash, disputeTimeout) */
  async getAccountInfo(entityId: string, counterpartyId: string): Promise<{ nonce: bigint; disputeHash: string; disputeTimeout: bigint }> {
    if (!this.depositoryAddress || !this.depositoryInterface) throw new Error('Depository not deployed');

    const accountKey = computeAccountKey(entityId, counterpartyId);

    const callData = this.depositoryInterface.encodeFunctionData('_accounts', [accountKey]);
    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });
    if (result.execResult.exceptionError) {
      throw new Error(
        `BROWSERVM_ACCOUNT_INFO_READ_FAILED:${safeStringify(result.execResult.exceptionError)}`,
      );
    }

    const decoded = this.depositoryInterface.decodeFunctionResult('_accounts', result.execResult.returnValue);
    return {
      nonce: BigInt(decoded['nonce']),
      disputeHash: String(decoded['disputeHash']),
      disputeTimeout: BigInt(decoded['disputeTimeout']),
    };
  }

  /** When the reveal registry first saw the secret of each hash, in seconds, or 0. */
  async revealedAt(hashes: readonly string[]): Promise<ReadonlyMap<string, bigint>> {
    return new Map(await Promise.all(hashes.map(async hash => [hash, await this.readSecretReveal(hash)] as const)));
  }

  private async readSecretReveal(hash: string): Promise<bigint> {
    if (!this.depositoryAddress || !this.depositoryInterface) throw new Error('Depository not deployed');
    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: ethers.getBytes(this.depositoryInterface.encodeFunctionData('secretReveals', [hash])),
      gasLimit: 100000n,
    });
    if (result.execResult.exceptionError) {
      throw new Error(`BROWSERVM_SECRET_REVEAL_READ_FAILED:${safeStringify(result.execResult.exceptionError)}`);
    }
    return BigInt(this.depositoryInterface.decodeFunctionResult('secretReveals', result.execResult.returnValue)[0]);
  }

  /** The local chain keeps every log in memory, so no block has to be searched. */
  async revealLogs(hash: string): Promise<ReturnType<BrowserVMProvider['getLogs']>> {
    return this.getLogs(secretRevealFilter(this.getDepositoryAddress(), hash));
  }

  /** Read the active FIFO debt queue through the current public mapping ABI. */
  async getDebts(entityId: string, tokenId: number): Promise<Array<{ amount: bigint; creditor: string }>> {
    if (!this.depositoryAddress || !this.depositoryInterface) throw new Error('Depository not deployed');

    // Use per-token _debtIndex and debtOutstanding (Depository.activeDebts is entity-wide
    // across all tokens, and forgiven mid-queue entries leave zero-amount holes).
    const { address: depositoryAddress, iface: depositoryIface } = this.requireDepository();
    const readUint = async (functionName: '_debtIndex' | 'debtOutstanding'): Promise<bigint> => {
      const call = depositoryIface.encodeFunctionData(functionName, [entityId, tokenId]);
      const result = await this.runReadOnlyCall({
        to: depositoryAddress,
        caller: this.deployerAddress,
        data: hexToBytes(call as `0x${string}`),
        gasLimit: 500_000n,
      });
      if (result.execResult.exceptionError) {
        throw new Error(
          `BROWSERVM_DEBT_METADATA_READ_FAILED:function=${functionName}:` +
          `${safeStringify(result.execResult.exceptionError)}`,
        );
      }
      const decoded = depositoryIface.decodeFunctionResult(
        functionName,
        result.execResult.returnValue,
      );
      return functionName === 'debtOutstanding' ? decodeUint768(decoded) : BigInt(decoded[0]);
    };
    const [cursor, outstanding] = await Promise.all([
      readUint('_debtIndex'),
      readUint('debtOutstanding'),
    ]);
    if (outstanding === 0n) return [];
    const debts: Array<{ amount: bigint; creditor: string }> = [];
    let observedOutstanding = 0n;
    let offset = 0n;

    while (observedOutstanding < outstanding) {
      if (offset >= BigInt(MAX_BROWSER_VM_DEBT_QUEUE_READS)) {
        throw new Error(
          `BROWSERVM_DEBT_QUEUE_READ_LIMIT:entity=${entityId}:token=${tokenId}:` +
          `reads=${offset}:limit=${MAX_BROWSER_VM_DEBT_QUEUE_READS}`,
        );
      }
      const index = cursor + offset;
      offset += 1n;
      const debtCall = this.depositoryInterface.encodeFunctionData('_debts', [entityId, tokenId, index]);
      const debtResult = await this.runReadOnlyCall({
        to: this.depositoryAddress,
        caller: this.deployerAddress,
        data: hexToBytes(debtCall as `0x${string}`),
        gasLimit: 500_000n,
      });
      if (debtResult.execResult.exceptionError) {
        throw new Error(
          `BROWSERVM_DEBT_ENTRY_READ_FAILED:index=${index}:` +
          `${safeStringify(debtResult.execResult.exceptionError)}`,
        );
      }
      const [creditor, amountRaw] = this.depositoryInterface.decodeFunctionResult(
        '_debts',
        debtResult.execResult.returnValue,
      );
      const amount = decodeUint512(amountRaw);
      if (amount === 0n) continue;
      if (amount < 0n) throw new Error(`BROWSERVM_DEBT_ENTRY_ZERO:index=${index}`);
      observedOutstanding += amount;
      debts.push({ creditor: String(creditor), amount });
    }

    if (observedOutstanding !== outstanding) {
      throw new Error(
        `BROWSERVM_DEBT_OUTSTANDING_MISMATCH:entity=${entityId}:token=${tokenId}:` +
        `observed=${observedOutstanding}:contract=${outstanding}`,
      );
    }
    return debts;
  }

  /** Enforce debts (FIFO) */
  async enforceDebts(entityId: string, tokenId: number, maxIterations: number | bigint = 100n): Promise<void> {
    const { address: depositoryAddress, iface: depositoryIface } = this.requireDepository();

    // Use ethers Interface for ABI encoding (same as mainnet)
    const callData = depositoryIface.encodeFunctionData('enforceDebts', [entityId, tokenId, BigInt(maxIterations)]);

    const { result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: depositoryAddress,
        gasLimit: 2000000n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('write.enforce_debts_failed', { entityId, tokenId, error });
      throw new Error(`enforceDebts failed: ${error}`);
    }
    console.log(`[BrowserVM] Enforced debts for ${entityId.slice(0, 10)}...`);
  }

  /** Process batch (Hanko) - calls Depository.processBatch() directly (no TS logic duplication) */
  async processBatch(entityId: string, encodedBatch: string, hankoData: string, nonce: bigint): Promise<JEvent[]> {
    return this.processBatchWithSigner(entityId, encodedBatch, hankoData, nonce, this.deployerPrivKey);
  }

  async processBatchAs(
    entityId: string,
    encodedBatch: string,
    hankoData: string,
    nonce: bigint,
    txPrivKey: Uint8Array,
  ): Promise<JEvent[]> {
    return this.processBatchWithSigner(entityId, encodedBatch, hankoData, nonce, txPrivKey);
  }

  private async processBatchWithSigner(
    entityId: string,
    encodedBatch: string,
    hankoData: string,
    nonce: bigint,
    txPrivKey: Uint8Array,
  ): Promise<JEvent[]> {
    const { address: depositoryAddress, iface: depositoryIface } = this.requireDepository();

    console.log(`[BrowserVM] processBatch: calling contract with hanko (nonce=${nonce})...`);

    // BrowserVM submits as admin to mirror J-machine execution (Hanko still enforced on-chain).
    // Call Depository.processBatch() - ALL logic in Solidity (single source of truth)
    const paddedEntityId = toEntityId(entityId);
    const callData = depositoryIface.encodeFunctionData('processBatch', [paddedEntityId, encodedBatch, hankoData, nonce]);

    const { tx, result } = await this.runTxWithNonce(
      createAddressFromPrivateKey(txPrivKey),
      (currentNonce) => createLegacyTx({
        to: depositoryAddress,
        gasLimit: 16_777_216n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(txPrivKey),
    );

    if (result.execResult.exceptionError) {
      let claimedEntityId: string | null = null;
      let expectedNextNonce: bigint | null = null;
      let batchSummary: string | null = null;
      let revertReason: string | null = null;
      const returnData = bytesToHex(result.execResult.returnValue || new Uint8Array());
      try {
        const batchHash = computeBatchHankoHash(
          BigInt(this.common.chainId()),
          depositoryAddress.toString(),
          paddedEntityId,
          encodedBatch,
          nonce,
        );
        claimedEntityId = chainHankoTargetEntityId(hankoData, batchHash);
        expectedNextNonce = (await this.getEntityNonce(claimedEntityId)) + 1n;
        const batch = decodeJBatch(encodedBatch);
        batchSummary = safeStringify(summarizeBatch(batch));
        if (returnData !== '0x') {
          try {
            const parsed = this.depositoryInterface?.parseError(returnData);
            if (parsed) {
              revertReason = `${parsed.name}(${parsed.args?.map((arg: unknown) => String(arg)).join(', ')})`;
            }
          } catch {
            // fall through
          }
          if (!revertReason && returnData.startsWith('0x08c379a0')) {
            try {
              const decodedReason = ethers.AbiCoder.defaultAbiCoder().decode(
                ['string'],
                `0x${returnData.slice(10)}`
              );
              revertReason = String(decodedReason[0]);
            } catch {
              // best-effort only
            }
          }
        }
      } catch {
        // best-effort debug only
      }
      console.log('[BrowserVM] processBatch revert:', safeStringify(result.execResult.exceptionError));
      if (returnData !== '0x') {
        console.log('  returnData:', returnData);
      }
      if (revertReason) {
        console.log('  revertReason:', revertReason);
      }
      if (claimedEntityId) {
        console.log(`[BrowserVM] Hanko entity=${claimedEntityId.slice(0, 10)}..., nonce=${nonce} expectedNext=${expectedNextNonce}`);
      }
      if (batchSummary) {
        console.log(`[BrowserVM] Batch summary: ${batchSummary}`);
      }
      const errorLabel = result.execResult.exceptionError.error || 'revert';
      const reasonSuffix = revertReason ? ` (${revertReason})` : '';
      throw new Error(`Batch processing failed: ${errorLabel}${reasonSuffix}`);
    }

    // Log raw events before parsing
    const rawLogs = result.execResult.logs || [];
    console.log(`[BrowserVM] processBatch raw logs: ${rawLogs.length}`);
    (rawLogs as EthereumLog[]).forEach((log, i) => {
      console.log(`   Log ${i}: topics=${log[1]?.length || 0}, data=${log[2]?.length || 0} bytes`);
    });

    const events = await this.emitEvents(rawLogs, bytesToHex(tx.hash()));
    console.log(`[BrowserVM] ✅ Batch processed: ${events.length} events`);
    events.forEach(e => console.log(`   - ${e.name}`));

    return events;
  }

  async registerHashLadderReveal(registration: import('../../machine/batch').HashLadderRegistration): Promise<string> {
    if (!this.depositoryAddress || !this.depositoryInterface) throw new Error('Depository not deployed');
    const depository = this.depositoryAddress;
    const callData = this.depositoryInterface.encodeFunctionData('registerHashLadderReveal', [registration]);
    const { tx, result } = await this.runTxWithNonce(this.deployerAddress, nonce => createLegacyTx({
      to: depository, gasLimit: 3_000_000n, gasPrice: 10n,
      data: hexToBytes(callData as `0x${string}`), nonce,
    }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError) throw new Error(
      `HASH_LADDER_REVEAL_FAILED:${result.execResult.exceptionError}:${bytesToHex(result.execResult.returnValue)}`);
    const txHash = bytesToHex(tx.hash());
    await this.emitEvents(result.execResult.logs || [], txHash);
    return txHash;
  }

  /** Execute one already quorum-certified EntityRegistry action. */
  async submitEntityRegistryAction(
    intent: EntityRegistryActionIntent,
    hankoData: string,
    expected: {
      entityId: string;
      kind: EntityRegistryActionIntent['payload']['kind'];
    },
  ): Promise<JEvent[]> {
    if (!this.entityRegistryAddress || !this.entityRegistryInterface) {
      throw new Error('EntityRegistry not deployed');
    }
    const entityRegistryAddress = this.entityRegistryAddress;
    if (hankoData === '0x') {
      throw new Error('ENTITY_REGISTRY_ACTION_HANKO_MISSING');
    }
    assertChainHankoShape(hankoData);
    assertEntityRegistryActionIntent(intent, {
      chainId: this.getChainId(),
      entityRegistryAddress: this.entityRegistryAddress.toString(),
      depositoryAddress: this.depositoryAddress?.toString() ?? '',
      entityId: toEntityId(expected.entityId),
      expectedKind: expected.kind,
    });
    const chainNonce = await this.getEntityRegistryActionNonce(intent.entityId);
    if (chainNonce >= intent.actionNonce) {
      const receipt = this.getEntityRegistryActionReceipt(intent.entityId, intent.actionNonce);
      if (!receipt) {
        throw new Error(
          `ENTITY_REGISTRY_ACTION_NONCE_CONSUMED_WITHOUT_RECEIPT:` +
          `${intent.entityId}:${intent.actionNonce.toString()}:${chainNonce.toString()}`,
        );
      }
      assertEntityRegistryActionResolutionReceipt(intent, receipt);
      return [receipt];
    }
    if (chainNonce + 1n !== intent.actionNonce) {
      throw new Error(
        `ENTITY_REGISTRY_ACTION_CHAIN_NONCE_MISMATCH:` +
        `${intent.actionNonce.toString()}:${(chainNonce + 1n).toString()}`,
      );
    }
    const callData = intent.payload.kind === 'entityTransferTokens'
      ? this.entityRegistryInterface.encodeFunctionData('entityTransferTokens', [
          intent.entityNumber,
          intent.payload.transfer.to,
          intent.payload.transfer.tokenId,
          intent.payload.transfer.amount,
          hankoData,
        ])
      : intent.payload.kind === 'releaseControlShares'
        ? this.entityRegistryInterface.encodeFunctionData('releaseControlShares', [
            intent.entityNumber,
            intent.payload.release.recipientAddress,
            intent.payload.release.controlAmount,
            intent.payload.release.dividendAmount,
            intent.payload.release.purpose,
            hankoData,
          ])
        : this.entityRegistryInterface.encodeFunctionData('cancelEntityRegistryAction', [
            intent.entityNumber,
            intent.payload.cancel.cancelledActionHash,
            intent.payload.cancel.cancelledActionKind,
            hankoData,
          ]);
    const { tx, result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: entityRegistryAddress,
        gasLimit: 10_000_000n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError) {
      const returnData = bytesToHex(result.execResult.returnValue || new Uint8Array());
      let reason = String(result.execResult.exceptionError.error || result.execResult.exceptionError);
      if (returnData !== '0x') {
        try {
          const parsed = this.entityRegistryInterface.parseError(returnData);
          if (parsed) reason = `${parsed.name}(${parsed.args.map((arg: unknown) => String(arg)).join(',')})`;
        } catch {
          // The raw EVM error and return bytes remain in the thrown failure.
        }
      }
      throw new Error(`ENTITY_REGISTRY_ACTION_SUBMIT_FAILED:${reason}:returnData=${returnData}`);
    }
    const events = await this.emitEvents(result.execResult.logs || [], bytesToHex(tx.hash()));
    const exact = events.filter((event) =>
      event.name === 'EntityRegistryActionExecuted' || event.name === 'EntityRegistryActionCancelled');
    const [resolvedExact] = exact;
    if (exact.length !== 1 || !resolvedExact) {
      throw new Error(`ENTITY_REGISTRY_ACTION_RECEIPT_COUNT_INVALID:${exact.length}`);
    }
    assertEntityRegistryActionResolutionReceipt(intent, resolvedExact);
    return events;
  }

  /** Submit a reserve-backed CONTROL or BOARD proposal; Runtime signer only pays gas. */
  async submitControlBoardProposal(
    targetEntityId: string,
    encodedBoard: string,
    supporterHankos: string[],
    authority: 0 | 1 = 1,
  ): Promise<JEvent[]> {
    if (!this.entityRegistryAddress || !this.entityRegistryInterface) {
      throw new Error('EntityRegistry not deployed');
    }
    const entityRegistryAddress = this.entityRegistryAddress;
    if (supporterHankos.length === 0 || supporterHankos.some((hanko) => !/^0x(?:[0-9a-f]{2})+$/i.test(hanko))) {
      throw new Error('CONTROL_BOARD_PROPOSAL_HANKOS_INVALID');
    }
    const callData = this.entityRegistryInterface.encodeFunctionData('proposeBoard', [
      targetEntityId,
      encodedBoard,
      authority,
      supporterHankos,
    ]);
    const { tx, result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: entityRegistryAddress,
        gasLimit: 10_000_000n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError) {
      const returnData = bytesToHex(result.execResult.returnValue || new Uint8Array());
      let reason = String(result.execResult.exceptionError.error || result.execResult.exceptionError);
      if (returnData !== '0x') {
        try {
          const parsed = this.entityRegistryInterface.parseError(returnData);
          if (parsed) reason = `${parsed.name}(${parsed.args.map((arg: unknown) => String(arg)).join(',')})`;
        } catch {
          // Preserve the raw EVM error and return data below.
        }
      }
      throw new Error(`CONTROL_BOARD_PROPOSAL_SUBMIT_FAILED:${reason}:returnData=${returnData}`);
    }
    const events = await this.emitEvents(result.execResult.logs || [], bytesToHex(tx.hash()));
    if (events.filter((event) => event.name === 'BoardProposed').length !== 1) {
      throw new Error('CONTROL_BOARD_PROPOSAL_RECEIPT_INVALID');
    }
    return events;
  }

  async activateBoard(targetEntityId: string): Promise<JEvent[]> {
    if (!this.entityRegistryAddress || !this.entityRegistryInterface) {
      throw new Error('EntityRegistry not deployed');
    }
    const entityRegistryAddress = this.entityRegistryAddress;
    const callData = this.entityRegistryInterface.encodeFunctionData('activateBoard', [targetEntityId]);
    const { tx, result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: entityRegistryAddress,
        gasLimit: 10_000_000n,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));
    if (result.execResult.exceptionError) {
      const returnData = bytesToHex(result.execResult.returnValue || new Uint8Array());
      throw new Error(`CONTROL_BOARD_ACTIVATION_FAILED:${String(result.execResult.exceptionError)}:${returnData}`);
    }
    const events = await this.emitEvents(result.execResult.logs || [], bytesToHex(tx.hash()));
    if (events.filter((event) => event.name === 'BoardActivated').length !== 1) {
      throw new Error('CONTROL_BOARD_ACTIVATION_RECEIPT_INVALID');
    }
    return events;
  }

  async processEntityBatch(
    entityId: string,
    batch: import('../../machine/batch').JBatch,
    hankoPrivKey: Uint8Array,
    txPrivKey: Uint8Array = this.deployerPrivKey,
  ): Promise<JEvent[]> {
    if (!this.depositoryAddress || !this.entityRegistryAddress) {
      throw new Error('Depository not deployed');
    }
    const currentEntityNonce = await this.getEntityNonce(entityId);
    const { encodedBatch, hankoData, nextNonce } = prepareSignedBatch(
      batch,
      entityId,
      hankoPrivKey,
      BigInt(this.common.chainId()),
      this.depositoryAddress.toString(),
      currentEntityNonce,
    );
    return this.processBatchWithSigner(
      entityId,
      encodedBatch,
      hankoData,
      nextNonce,
      txPrivKey,
    );
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //                              TIME TRAVEL (J-MACHINE STATE)
  // ═══════════════════════════════════════════════════════════════════════════

  /** Capture current EVM state root (32 bytes) - for JReplica */
  async captureStateRoot(): Promise<Uint8Array> {
    return await this.runExclusiveVmOperation(async () => this.vm.stateManager.getStateRoot());
  }

  captureChainCheckpoint(): BrowserVmChainCheckpoint {
    return {
      blockHeight: this.blockHeight,
      blockHash: this.blockHash,
      blockTimestamp: this.blockTimestamp,
      entityRegistryDeploymentBlock: this.entityRegistryDeploymentBlock,
      blockHashes: [...this.blockHashes.entries()],
      blockReceiptRoots: [...this.blockReceiptRoots.entries()],
      txReceipts: [...this.txReceipts.entries()].map(([hash, receipt]) => [hash, {
        ...receipt,
        logs: receipt.logs.map((log) => ({ ...log, topics: [...log.topics] })),
      }]),
    };
  }

  private async validateChainCheckpoint(
    checkpoint: BrowserVmChainCheckpoint,
  ): Promise<ValidatedBrowserVmChainCheckpoint> {
    if (!Number.isSafeInteger(checkpoint.blockHeight) || checkpoint.blockHeight < 0) {
      throw new Error(`BROWSERVM_CHECKPOINT_HEIGHT_INVALID:${String(checkpoint.blockHeight)}`);
    }
    if (!Number.isFinite(checkpoint.blockTimestamp) || checkpoint.blockTimestamp < 0) {
      throw new Error(`BROWSERVM_CHECKPOINT_TIMESTAMP_INVALID:${String(checkpoint.blockTimestamp)}`);
    }
    if (
      !Number.isSafeInteger(checkpoint.entityRegistryDeploymentBlock) ||
      checkpoint.entityRegistryDeploymentBlock < 1 ||
      checkpoint.entityRegistryDeploymentBlock > checkpoint.blockHeight
    ) {
      throw new Error(
        `BROWSERVM_CHECKPOINT_ENTITY_REGISTRY_BLOCK_INVALID:${String(checkpoint.entityRegistryDeploymentBlock)}`,
      );
    }
    const blockHash = normalizeCheckpointHash(checkpoint.blockHash, 'BROWSERVM_CHECKPOINT_HASH_INVALID');
    const blockHashes = checkpointBlockHashes(checkpoint);
    if (checkpoint.blockHeight > 0 && blockHashes.get(checkpoint.blockHeight) !== blockHash) {
      throw new Error(`BROWSERVM_CHECKPOINT_TIP_MISMATCH:${checkpoint.blockHeight}`);
    }
    const blockReceiptRoots = checkpointReceiptRoots(checkpoint);
    const txReceipts = checkpointReceipts(checkpoint, blockHashes);
    await assertCheckpointReceiptRoots(txReceipts, blockReceiptRoots);
    return { blockHashes, blockReceiptRoots, txReceipts };
  }

  private applyChainCheckpoint(
    checkpoint: BrowserVmChainCheckpoint,
    validated: ValidatedBrowserVmChainCheckpoint,
  ): void {
    this.blockHeight = checkpoint.blockHeight;
    this.blockHash = checkpoint.blockHash.toLowerCase();
    this.blockTimestamp = checkpoint.blockTimestamp;
    this.entityRegistryDeploymentBlock = checkpoint.entityRegistryDeploymentBlock;
    this.blockHashes = validated.blockHashes;
    this.blockReceiptRoots = validated.blockReceiptRoots;
    this.txReceipts = validated.txReceipts;
    this.activeBlock = null;
    this.activeBlockGasUsed = 0n;
  }

  async restoreChainCheckpoint(checkpoint: BrowserVmChainCheckpoint): Promise<void> {
    await this.runExclusiveVmOperation(async () => {
      const validated = await this.validateChainCheckpoint(checkpoint);
      this.applyChainCheckpoint(checkpoint, validated);
    });
  }

  /** Time travel to historical state root */
  async timeTravel(stateRoot: Uint8Array): Promise<void> {
    await this.runExclusiveVmOperation(async () => this.vm.stateManager.setStateRoot(stateRoot));
    this.log(`[BrowserVM] Time traveled to state root: ${Buffer.from(stateRoot).toString('hex').slice(0, 16)}...`);
  }

  /** Get current block number */
  getBlockNumber(): bigint {
    return BigInt(this.blockHeight);
  }

  getEntityRegistryDeploymentBlock(): number {
    if (!Number.isSafeInteger(this.entityRegistryDeploymentBlock) || this.entityRegistryDeploymentBlock < 1) {
      throw new Error('BROWSERVM_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_UNAVAILABLE');
    }
    return this.entityRegistryDeploymentBlock;
  }

  getBlockTimestamp(): number {
    return this.blockTimestamp;
  }

  /** Mine a real empty jurisdiction block without fabricating a transaction. */
  async mineEmptyBlock(timestampMs = this.blockTimestamp + 1_000): Promise<number> {
    return await this.runExclusiveVmOperation(async () => {
      if (this.activeBlock) throw new Error('BROWSERVM_EMPTY_BLOCK_DURING_ACTIVE_BLOCK');
      this.createBlock(timestampMs);
      return this.blockHeight;
    });
  }

  /** Get chainId for batch hanko hashing */
  getChainId(): bigint {
    if (!this.common) return BigInt(this.configuredChainId);
    const id = (this.common as EthereumCommon & { chainId?: () => bigint | number }).chainId?.();
    if (typeof id === 'bigint') return id;
    if (typeof id === 'number') return BigInt(id);
    return BigInt(this.configuredChainId);
  }

  /** Get current entity batch nonce (Depository.entityNonces) */
  async getEntityNonce(entityId: string): Promise<bigint> {
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }
    const normalizedEntityId = toEntityId(entityId);
    const callData = this.depositoryInterface.encodeFunctionData('entityNonces', [normalizedEntityId]);
    const result = await this.runReadOnlyCall({
      to: this.depositoryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100000n,
    });
    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.entity_nonce_failed', { entityId: normalizedEntityId, error });
      throw new Error(`BROWSERVM_ENTITY_NONCE_READ_FAILED:${error}`);
    }
    const decoded = this.depositoryInterface.decodeFunctionResult('entityNonces', result.execResult.returnValue);
    return BigInt(decoded[0]);
  }

  /** Current EntityRegistry action nonce from the local VM contract. */
  async getEntityRegistryActionNonce(entityId: string): Promise<bigint> {
    if (!this.entityRegistryAddress || !this.entityRegistryInterface) {
      throw new Error('EntityRegistry not deployed');
    }
    const normalizedEntityId = toEntityId(entityId);
    const callData = this.entityRegistryInterface.encodeFunctionData('entityActionNonces', [normalizedEntityId]);
    const result = await this.runReadOnlyCall({
      to: this.entityRegistryAddress,
      caller: this.deployerAddress,
      data: hexToBytes(callData as `0x${string}`),
      gasLimit: 100_000n,
    });
    if (result.execResult.exceptionError) {
      throw new Error(`BROWSERVM_ENTITY_REGISTRY_NONCE_READ_FAILED:${normalizedEntityId}`);
    }
    const decoded = this.entityRegistryInterface.decodeFunctionResult(
      'entityActionNonces',
      result.execResult.returnValue,
    );
    return BigInt(decoded[0]);
  }

  hasProcessedBatch(entityId: string, batchHash: string, entityNonce: bigint): boolean {
    if (!this.depositoryAddress || !this.depositoryInterface) {
      throw new Error('Depository not deployed');
    }
    const { address: depositoryAddress, iface: depositoryIface } = this.requireDepository();
    const event = depositoryIface.getEvent('HankoBatchProcessed');
    if (!event) throw new Error('BROWSERVM_HANKO_BATCH_EVENT_ABI_MISSING');
    const logs = this.getLogs({
      address: depositoryAddress.toString(),
      topics: [
        event.topicHash,
        ethers.zeroPadValue(toEntityId(entityId), 32),
        ethers.zeroPadValue(batchHash, 32),
      ],
    }).filter((log) => {
      const parsed = depositoryIface.parseLog({ topics: log.topics, data: log.data });
      return parsed?.name === 'HankoBatchProcessed' &&
        BigInt(parsed.args['nonce']) === entityNonce;
    });
    if (logs.length > 1) {
      throw new Error(
        `BROWSERVM_HANKO_BATCH_RECEIPT_DUPLICATE:${entityId}:${batchHash}:${entityNonce.toString()}`,
      );
    }
    return logs.length === 1;
  }

  getEntityRegistryActionReceipt(
    entityId: string,
    actionNonce: bigint,
  ): JEvent | null {
    const entityRegistryAddress = this.entityRegistryAddress;
    const entityRegistryIface = this.entityRegistryInterface;
    if (!entityRegistryAddress || !entityRegistryIface) {
      throw new Error('EntityRegistry not deployed');
    }
    const logs = (['EntityRegistryActionExecuted', 'EntityRegistryActionCancelled'] as const)
      .flatMap((eventName) => {
        const event = entityRegistryIface.getEvent(eventName);
        if (!event) throw new Error(`BROWSERVM_ENTITY_REGISTRY_ACTION_EVENT_ABI_MISSING:${eventName}`);
        return this.getLogs({
          address: entityRegistryAddress.toString(),
          topics: [
            event.topicHash,
            ethers.zeroPadValue(toEntityId(entityId), 32),
            ethers.zeroPadValue(ethers.toBeHex(actionNonce), 32),
          ],
        });
      });
    if (logs.length > 1) {
      throw new Error(`BROWSERVM_ENTITY_REGISTRY_RECEIPT_DUPLICATE:${entityId}:${actionNonce.toString()}`);
    }
    const log = logs[0];
    if (!log) return null;
    const parsed = entityRegistryIface.parseLog({ topics: log.topics, data: log.data });
    if (
      !parsed ||
      (parsed.name !== 'EntityRegistryActionExecuted' && parsed.name !== 'EntityRegistryActionCancelled')
    ) {
      throw new Error(`BROWSERVM_ENTITY_REGISTRY_RECEIPT_DECODE_FAILED:${log.transactionHash}`);
    }
    return {
      name: parsed.name,
      args: Object.fromEntries(parsed.fragment.inputs.map((input, index) => [input.name, parsed.args[index]])),
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      logIndex: log.logIndex,
    };
  }

  /** Check if initialized */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Execute settlement.
   * Signature is required for state changes.
   *
   * @param leftEntity - The left entity (smaller entityId)
   * @param rightEntity - The right entity (larger entityId)
   * @param sig - Hanko signature from counterparty (required if there are changes).
   */
  async settle(
    leftEntity: string,
    rightEntity: string,
    diffs: Array<{
      tokenId: number;
      leftDiff: bigint;
      rightDiff: bigint;
      collateralDiff: bigint;
      ondeltaDiff: bigint;
    }>,
    forgiveDebts: Array<{ leftIsDebtor: boolean; tokenId: number; debtIndex: number; createdSeq: bigint }> = [],
    sig?: string
  ): Promise<JEvent[]> {
    const hasChanges = diffs.length > 0 || forgiveDebts.length > 0;
    const finalSig = sig || '0x';
    if (hasChanges && finalSig === '0x') {
      throw new Error('Settlement signature required for settle');
    }

    const accountInfo = await this.getAccountInfo(leftEntity, rightEntity);
    const settlementNonce = requireBoundaryUint(
      accountInfo.nonce + 1n,
      'BROWSERVM_SETTLEMENT_NONCE_INVALID',
    );
    const batch = createEmptyBatch();
    batchAddSettlement(
      { batch, jurisdiction: null, lastBroadcast: 0, broadcastCount: 0, failedAttempts: 0, status: 'empty' },
      leftEntity,
      rightEntity,
      diffs,
      forgiveDebts,
      finalSig,
      settlementNonce,
    );
    const signerWallet = this.getSigningWallet(leftEntity);
    return this.processEntityBatch(leftEntity, batch, ethers.getBytes(signerWallet.privateKey));
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  ENTITY PROVIDER QUERIES - Real contract calls via BrowserVM
  // ═══════════════════════════════════════════════════════════════════════════

  /** Subscribe to all EVM events - j-watcher uses this for BrowserVM mode */
  /**
   * Subscribe to batched events. Callback receives ALL events from a single
   * transaction/block together, matching real blockchain behavior.
   */
  onAny(callback: (events: JEvent[]) => void | Promise<void>): () => void {
    this.eventCallbacks.add(callback);
    this.log(`[BrowserVM] onAny registered (${this.eventCallbacks.size} callbacks)`);
    return () => {
      this.eventCallbacks.delete(callback);
      this.log(`[BrowserVM] onAny unsubscribed (${this.eventCallbacks.size} callbacks)`);
    };
  }

  /**
   * Emit events to all registered callbacks as a BATCH.
   * All events from one transaction are sent together, matching blockchain behavior.
   */
  private async emitEvents(
    logs: EthereumLog[],
    transactionHash: string,
  ): Promise<JEvent[]> {
    this.log(`🔊 [BrowserVM] emitEvents ENTRY: raw logs=${logs.length}, callbacks=${this.eventCallbacks.size}`);
    const receipt = this.txReceipts.get(transactionHash);
    if (!receipt) throw new Error(`BROWSERVM_EVENT_RECEIPT_MISSING:${transactionHash}`);
    const decoded = decodeBrowserVmEvents(
      logs,
      this.eventCarriers(),
      this.blockHeight,
      this.blockHash,
      transactionHash,
      this.getBlockLogOffset(receipt),
    );
    const events = await Promise.all(decoded.map(async event => attachRevealedSecrets(
      await resolveDisputeLogReferences(event, async target =>
        this.getLogs(disputeReferenceFilter(target, this.getDepositoryAddress()))),
      this.clauseEvaluatorAddress?.toString(), this,
    )));
    this.log(`🔊 [BrowserVM] emitEvents: parsed ${events.length} events`);

    // Log individual events for debugging
    for (const event of events) {
      this.log(`   📣 EVENT: ${event.name} | ${safeStringify(event.args).slice(0, 80)}`);
    }

    // Emit BATCH to each callback (not one-by-one)
    if (events.length > 0) {
      for (const cb of this.eventCallbacks) {
        await cb(events);
        this.log(`   ✓ batch of ${events.length} events fired to callback`);
      }
    }

    return events;
  }

  /**
   * ABI decoding is strict only for contracts owned by this BrowserVM stack.
   * Logs from ERC20s and other callers are telemetry; a malformed log from a
   * known protocol contract is corruption and must stop ingestion.
   */
  private eventCarriers(): BrowserVmEventCarrier[] {
    const carriers: BrowserVmEventCarrier[] = [];
    if (this.depositoryAddress && this.depositoryInterface && this.accountInterface) {
      carriers.push({
        address: this.depositoryAddress.toString(),
        interfaces: [this.depositoryInterface, this.accountInterface],
      });
    }
    if (this.entityRegistryAddress && this.entityRegistryInterface) {
      carriers.push({
        address: this.entityRegistryAddress.toString(),
        interfaces: [this.entityRegistryInterface],
      });
    }
    return carriers;
  }

  /** Get next available entity number from EntityRegistry contract */
  async getNextEntityNumber(): Promise<number> {
    if (!this.entityRegistryAddress || !this.entityRegistryInterface) {
      throw new Error('EntityRegistry not deployed');
    }

    // Read nextNumber public variable
    const callData = this.entityRegistryInterface.encodeFunctionData('nextNumber');

    const result = await this.runReadOnlyCall({
      to: this.entityRegistryAddress,
      data: hexToBytes(callData as `0x${string}`),
    });

    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.next_entity_number_failed', { error });
      throw new Error(`BROWSERVM_GET_NEXT_ENTITY_NUMBER_FAILED:${error}`);
    }

    const decoded = this.entityRegistryInterface.decodeFunctionResult('nextNumber', result.execResult.returnValue);
    return Number(decoded[0]);
  }

  /** Get entity info by ID from EntityRegistry contract */
  private describeEntityRegistryRevert(result: { execResult: { exceptionError?: unknown; returnValue?: Uint8Array } }): string {
    const returnData = bytesToHex(result.execResult.returnValue || new Uint8Array());
    let reason = String(
      (result.execResult.exceptionError as { error?: unknown } | undefined)?.error ?? result.execResult.exceptionError,
    );
    if (returnData !== '0x' && this.entityRegistryInterface) {
      try {
        const parsed = this.entityRegistryInterface.parseError(returnData);
        if (parsed) reason = `${parsed.name}(${parsed.args.map((arg: unknown) => String(arg)).join(',')})`;
      } catch {
        // Keep the raw EVM error when the return data is not a known custom error.
      }
    }
    return `${reason}:returnData=${returnData}`;
  }

  async getEntityInfo(entityId: string): Promise<{ exists: boolean; currentBoardHash?: string; registrationBlock?: number }> {
    if (!this.entityRegistryAddress || !this.entityRegistryInterface) {
      throw new Error('EntityRegistry not deployed');
    }

    // Use getEntityInfo view function
    const callData = this.entityRegistryInterface.encodeFunctionData('getEntityInfo', [entityId]);

    const result = await this.runReadOnlyCall({
      to: this.entityRegistryAddress,
      data: hexToBytes(callData as `0x${string}`),
    });

    if (result.execResult.exceptionError) {
      const error = String(result.execResult.exceptionError);
      browserVmLog.error('read.entity_info_failed', { entityId, error });
      throw new Error(`BROWSERVM_GET_ENTITY_INFO_FAILED:${error}`);
    }

    // Decode: (bool exists, bytes32 currentBoardHash, bytes32 proposedBoardHash, uint256 registrationBlock).
    // No on-chain name registry: human names are a relay/UI concern.
    const decoded = this.entityRegistryInterface.decodeFunctionResult('getEntityInfo', result.execResult.returnValue);
    return {
      exists: decoded[0] as boolean,
      currentBoardHash: decoded[1] as string,
      registrationBlock: Number(decoded[3]),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //                              STATE PERSISTENCE
  // ═══════════════════════════════════════════════════════════════════════════

  /** Serialize full EVM state (all trie nodes) for persistence */
  async serializeState(): Promise<BrowserVmSerializedState> {
    if (!this.initialized) throw new Error('BrowserVM not initialized');
    return await this.runExclusiveVmOperation(async () => {
      const stateRoot = await this.vm.stateManager.getStateRoot();
      const trieData = serializeBrowserVmTrieData(this.vm);

      this.log(`[BrowserVM] Serialized state: ${trieData.length} trie nodes, version=${BROWSERVM_CONTRACT_VERSION}`);

      return {
        version: BROWSERVM_CONTRACT_VERSION,
        chainId: this.configuredChainId,
        stateRoot: Buffer.from(stateRoot).toString('hex'),
        trieData,
        nonce: this.nonce.toString(),
        entityRegistryDeploymentBlock: this.entityRegistryDeploymentBlock,
        chain: this.captureChainCheckpoint(),
        addresses: {
          depository: this.depositoryAddress?.toString() || '',
          entityRegistry: this.entityRegistryAddress?.toString() || '',
        },
      };
    });
  }

  /** Restore EVM state from serialized data (for page reload) */
  async restoreState(data: BrowserVmSerializedState): Promise<void> {
    if (data.version !== BROWSERVM_CONTRACT_VERSION) {
      throw new Error(
        `BROWSERVM_STATE_VERSION_MISMATCH:${String(data.version)}:${BROWSERVM_CONTRACT_VERSION}`,
      );
    }
    const stateChainId = requireBrowserVmChainId(data.chainId, 'BROWSERVM_STATE_CHAIN_ID_INVALID');
    // The runtime's jurisdiction config is authoritative. Never adopt a chain
    // domain from persisted bytes: the same contract state restored under a
    // different block.chainid would invalidate every on-chain Hanko digest.
    if (stateChainId !== this.configuredChainId) {
      throw new Error(
        `BROWSERVM_STATE_CHAIN_ID_MISMATCH:${stateChainId}:${this.configuredChainId}`,
      );
    }
    const depositoryHex = normalizeBrowserVmAddress(data.addresses.depository);
    const entityRegistryHex = normalizeBrowserVmAddress(data.addresses.entityRegistry);
    if (!depositoryHex || !entityRegistryHex) throw storageFailure('BROWSERVM_STATE_ADDRESS_INVALID');
    if (!this.initialized) {
      // Need to init first to get contracts deployed structure
      await this.init({ chainId: this.configuredChainId });
    }
    await this.runExclusiveVmOperation(async () => {
      restoreBrowserVmTrieData(this.vm, data.trieData);
      await this.vm.stateManager.setStateRoot(decodeBrowserVmStateRoot(data.stateRoot));

      try {
        const nonceValue = typeof data.nonce === 'string' ? data.nonce : String(data.nonce ?? '');
        this.nonce = BigInt(nonceValue);
      } catch (error) {
        throw new Error(`BROWSERVM_NONCE_INVALID:${String(data.nonce)}`, { cause: error });
      }

      const deploymentBlock = Number(data.entityRegistryDeploymentBlock ?? 0);
      if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1) {
        throw new Error(`BROWSERVM_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID:${String(data.entityRegistryDeploymentBlock)}`);
      }
      this.entityRegistryDeploymentBlock = deploymentBlock;

      if (!data.chain) throw new Error('BROWSERVM_CHAIN_STATE_MISSING');
      const validated = await this.validateChainCheckpoint(data.chain);
      this.applyChainCheckpoint(data.chain, validated);

      this.depositoryAddress = createAddressFromString(`0x${depositoryHex}`);
      this.entityRegistryAddress = createAddressFromString(`0x${entityRegistryHex}`);

      this.log(`[BrowserVM] Restored state: ${data.trieData.length} trie nodes, root ${data.stateRoot.slice(0, 16)}...`);
    });
  }

  /** Sync all collaterals from BrowserVM for given account pairs */
  async syncAllCollaterals(
    accountPairs: Array<{ entityId: string; counterpartyId: string }>,
    tokenIds: readonly number[]
  ): Promise<Map<string, Map<number, { collateral: bigint; ondelta: bigint }>>> {
    const collaterals = new Map<string, Map<number, { collateral: bigint; ondelta: bigint }>>();
    const normalizedTokenIds = Array.from(new Set(tokenIds.filter((tokenId) => Number.isFinite(tokenId) && tokenId > 0)));

    for (const { entityId, counterpartyId } of accountPairs) {
      const accountKey = `${entityId}:${counterpartyId}`;
      for (const tokenId of normalizedTokenIds) {
        const data = await this.getCollateral(entityId, counterpartyId, tokenId);
        if (data.collateral > 0n || data.ondelta !== 0n) {
          let perToken = collaterals.get(accountKey);
          if (!perToken) {
            perToken = new Map();
            collaterals.set(accountKey, perToken);
          }
          perToken.set(tokenId, data);
        }
      }
    }

    this.log(`[BrowserVM] Synced collaterals for ${accountPairs.length} accounts across ${normalizedTokenIds.length} token(s)`);
    return collaterals;
  }

  /** Get current block height (counter per J-block) */
  getBlockHeight(): number {
    return this.blockHeight;
  }

  getBlockGasLimit(): bigint {
    return BLOCK_GAS_LIMIT;
  }

  /**
   * Build a new block header for the current J-block.
   * Used to give EVM contracts correct block.number/timestamp.
   */
  private createBlock(timestampMs: number): Block {
    const nextHeight = this.blockHeight + 1;
    const headerData = {
      parentHash: hexToBytes(this.blockHash as `0x${string}`),
      number: BigInt(nextHeight),
      timestamp: BigInt(unixMsToUnixSFloor(toUnixMs(timestampMs))),
      gasLimit: this.getBlockGasLimit(),
      baseFeePerGas: 1n, // Low base fee for simnet
    };
    const block = createBlock({ header: headerData }, { common: this.common });
    this.blockHeight = nextHeight;
    this.blockHash = bytesToHex(block.header.hash());
    this.blockHashes.set(nextHeight, this.blockHash);
    this.blockTimestamp = timestampMs;
    this.activeBlockGasUsed = 0n;
    return block;
  }

  /** Begin a J-block (all txs share the same block header). */
  beginJurisdictionBlock(timestampMs: number): void {
    this.activeBlock = this.createBlock(timestampMs);
    this.activeBlockGasUsed = 0n;
  }

  /** End a J-block. */
  endJurisdictionBlock(): void {
    this.activeBlock = null;
    this.activeBlockGasUsed = 0n;
  }

  /** Get current block hash */
  getBlockHash(): string {
    return this.blockHash;
  }

  getBlockHashAt(blockNumber: number): string {
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 1) {
      throw new Error(`BROWSERVM_BLOCK_HEIGHT_INVALID:${String(blockNumber)}`);
    }
    const blockHash = this.blockHashes.get(blockNumber);
    if (!blockHash) throw new Error(`BROWSERVM_BLOCK_HASH_UNAVAILABLE:${blockNumber}`);
    return blockHash;
  }

  /** Get transaction receipt by hash (for ethers compatibility) */
  getTransactionReceipt(txHash: string): BrowserVmStoredReceipt | null {
    return this.txReceipts.get(txHash) ?? null;
  }

  /** Stored indexes are receipt-local. Ethers and emitted events count all earlier logs in the block. */
  getBlockLogOffset(receipt: BrowserVmStoredReceipt): number {
    if (receipt.transactionIndex === 0) return 0;
    let offset = 0;
    for (const prior of this.txReceipts.values()) {
      if (
        prior.blockNumber === receipt.blockNumber &&
        prior.blockHash === receipt.blockHash &&
        prior.transactionIndex < receipt.transactionIndex
      ) {
        offset += prior.logs.length;
      }
    }
    return offset;
  }

  getLogs(filter?: {
    fromBlock?: number | bigint | string;
    toBlock?: number | bigint | string;
    address?: string | string[];
    topics?: Array<string | string[] | null>;
  }): Array<{
    address: string;
    topics: string[];
    data: string;
    blockNumber: number;
    blockHash: string;
    transactionHash: string;
    transactionIndex: number;
    logIndex: number;
    removed: boolean;
  }> {
    const parseBlock = (value: unknown, defaultValue: number): number => {
      if (value === undefined) return defaultValue;
      if (value === 'latest') return Number(this.getBlockNumber());
      if (value === 'earliest') return 0;
      if (!['number', 'bigint', 'string'].includes(typeof value) || String(value).trim() === '') {
        throw new TypeError(`BROWSERVM_BLOCK_FILTER_INVALID:${String(value)}`);
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new RangeError(`BROWSERVM_BLOCK_FILTER_INVALID:${String(value)}`);
      }
      return parsed;
    };
    const fromBlock = parseBlock(filter?.fromBlock, 0);
    const toBlock = parseBlock(filter?.toBlock, Number.MAX_SAFE_INTEGER);
    const addresses = (() => {
      const raw = filter?.address;
      if (!raw) return null;
      const values = Array.isArray(raw) ? raw : [raw];
      return new Set(values.map((entry) => entry.toLowerCase()));
    })();

    const topicMatches = (topics: string[]): boolean => {
      const expected = filter?.topics;
      if (!expected?.length) return true;
      for (let i = 0; i < expected.length; i++) {
        const wanted = expected[i];
        if (wanted === null || wanted === undefined) continue;
        const actual = topics[i]?.toLowerCase();
        if (!actual) return false;
        if (Array.isArray(wanted)) {
          if (!wanted.some((topic) => topic.toLowerCase() === actual)) return false;
        } else if (wanted.toLowerCase() !== actual) {
          return false;
        }
      }
      return true;
    };

    const logs: Array<{
      address: string;
      topics: string[];
      data: string;
      blockNumber: number;
      blockHash: string;
      transactionHash: string;
      transactionIndex: number;
      logIndex: number;
      removed: boolean;
    }> = [];
    const receipts = [...this.txReceipts.values()].sort((left, right) =>
      left.blockNumber - right.blockNumber || left.transactionIndex - right.transactionIndex);
    let blockNumber = -1;
    let blockLogIndex = 0;
    for (const receipt of receipts) {
      if (receipt.blockNumber < fromBlock || receipt.blockNumber > toBlock) continue;
      if (receipt.blockNumber !== blockNumber) {
        blockNumber = receipt.blockNumber;
        blockLogIndex = 0;
      }
      for (const log of receipt.logs) {
        const logIndex = blockLogIndex++;
        if (addresses && !addresses.has(log.address.toLowerCase())) continue;
        if (!topicMatches(log.topics)) continue;
        logs.push({
          ...log,
          logIndex,
          blockHash: receipt.blockHash,
          transactionIndex: receipt.transactionIndex,
          removed: false,
        });
      }
    }
    return logs.sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex);
  }

  async getAuthenticatedLogsForRange(
    fromBlock: number,
    toBlock: number,
    watchedAddresses: readonly string[],
  ): Promise<AuthenticatedRpcLog[]> {
    if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < 1 || toBlock < fromBlock) {
      throw new Error(`BROWSERVM_RECEIPT_RANGE_INVALID:${fromBlock}:${toBlock}`);
    }
    const addresses = new Set(watchedAddresses.map(value => ethers.getAddress(value).toLowerCase()));
    if (addresses.size === 0 || addresses.size !== watchedAddresses.length) {
      throw new Error('BROWSERVM_RECEIPT_WATCH_ADDRESS_INVALID');
    }
    const authenticated: AuthenticatedRpcLog[] = [];
    for (let blockNumber = fromBlock; blockNumber <= toBlock; blockNumber += 1) {
      const receipts = this.canonicalReceiptsAt(blockNumber);
      if (receipts.length === 0) continue;
      const committedRoot = this.blockReceiptRoots.get(blockNumber);
      if (!committedRoot) throw new Error(`BROWSERVM_RECEIPT_ROOT_MISSING:${blockNumber}`);
      const computedRoot = await computeCanonicalReceiptsRoot(receipts);
      if (computedRoot !== committedRoot) {
        throw new Error(
          `BROWSERVM_RECEIPT_ROOT_CORRUPTION:${blockNumber}:${committedRoot}:${computedRoot}`,
        );
      }
      const proofs = await createCanonicalReceiptProofs(receipts, committedRoot);
      let blockLogIndex = 0;
      for (const receipt of receipts) {
        const transactionIndex = Number(receipt.transactionIndex);
        const proof = proofs.get(transactionIndex);
        if (!proof) throw new Error(`BROWSERVM_RECEIPT_PROOF_MISSING:${blockNumber}:${transactionIndex}`);
        for (const [receiptLogIndex, log] of receipt.logs.entries()) {
          const logIndex = blockLogIndex;
          blockLogIndex += 1;
          if (!addresses.has(ethers.getAddress(log.address).toLowerCase())) continue;
          authenticated.push({
            address: log.address.toLowerCase(),
            topics: log.topics.map(topic => topic.toLowerCase()),
            data: log.data.toLowerCase(),
            blockNumber,
            blockHash: String(receipt.blockHash).toLowerCase(),
            transactionHash: String(receipt.transactionHash).toLowerCase(),
            transactionIndex,
            logIndex,
            index: logIndex,
            receiptProof: { ...proof, receiptLogIndex },
          });
        }
      }
    }
    return authenticated;
  }

  /** Set deterministic block timestamp for next tx/block */
  setBlockTimestamp(timestamp: number): void {
    if (!this.activeBlock) {
      this.blockTimestamp = timestamp;
    }
  }

  async runReadOnlyCall(
    request: Parameters<EthereumVm['evm']['runCall']>[0],
  ): Promise<Awaited<ReturnType<EthereumVm['evm']['runCall']>>> {
    return await this.runExclusiveVmOperation(async () => {
      const stateManager = this.vm.stateManager;
      await stateManager.checkpoint();
      let result: Awaited<ReturnType<EthereumVm['evm']['runCall']>> | undefined;
      let primaryError: unknown;
      try {
        // Supply the current simulated block header on read-only calls so `block.number`
        // and `block.timestamp` match state transitions (preventing `timestamp - 1` underflow).
        const block = request.block ?? this.activeBlock ?? (this.blockHeight > 0
          ? createBlock(
              {
                header: {
                  number: BigInt(this.blockHeight),
                  timestamp: BigInt(Math.floor(this.blockTimestamp / 1000)),
                  gasLimit: BLOCK_GAS_LIMIT,
                },
              },
              { common: this.common },
            )
          : undefined);
        result = await this.vm.evm.runCall(block ? { ...request, block } : request);
      } catch (error) {
        primaryError = error;
      }
      try {
        await stateManager.revert();
      } catch (revertError) {
        if (primaryError !== undefined) {
          throw new AggregateError([primaryError, revertError], 'BROWSERVM_READ_CALL_AND_REVERT_FAILED');
        }
        throw revertError;
      }
      if (primaryError !== undefined) throw primaryError;
      if (!result) throw new Error('BROWSERVM_READ_CALL_RESULT_MISSING');
      return result;
    });
  }

  private async runTxInBlock(tx: BrowserVmTx): Promise<BrowserVmRunTxResult> {
    return await this.runExclusiveVmOperation(async () => this.runTxInBlockUnlocked(tx));
  }

  private async runTxWithNonce(
    signerAddress: Address,
    buildTx: (nonce: bigint) => BrowserVmTx,
  ): Promise<{ tx: BrowserVmTx; result: BrowserVmRunTxResult }> {
    return await this.runExclusiveVmOperation(async () => {
      const account = await this.vm.stateManager.getAccount(signerAddress);
      const tx = buildTx(account?.nonce || 0n);
      return { tx, result: await this.runTxInBlockUnlocked(tx) };
    });
  }

  private async runTxInBlockUnlocked(tx: BrowserVmTx): Promise<BrowserVmRunTxResult> {
    const transactionHash = bytesToHex(tx.hash());
    if (this.txReceipts.has(transactionHash)) {
      throw new Error(`BROWSERVM_RECEIPT_DUPLICATE_TRANSACTION:${transactionHash}`);
    }
    const block = this.activeBlock ?? this.createBlock(this.blockTimestamp);
    const result = await runTx(this.vm, {
      tx,
      block,
      blockGasUsed: this.activeBlockGasUsed,
    });
    this.activeBlockGasUsed += result.totalGasSpent;
    await this.recordTransactionReceipt(
      result.execResult.logs || [],
      transactionHash,
      bytesToHex(tx.data),
      result.receipt,
      tx.type,
      {
        from: tx.getSenderAddress().toString(),
        to: tx.to?.toString() ?? null,
        contractAddress: !tx.to && result.createdAddress ? result.createdAddress.toString() : null,
        gasUsed: result.totalGasSpent,
      },
    );
    return result;
  }

  /** Register numbered entities via EntityRegistry contract (abi.encode(Board) preimages). */
  async registerNumberedEntitiesBatch(encodedBoards: string[]): Promise<{ entityNumbers: number[]; txHash: string }> {
    const entityRegistryAddress = this.entityRegistryAddress;
    const entityRegistryIface = this.entityRegistryInterface;
    if (!entityRegistryAddress || !entityRegistryIface) {
      throw new Error('EntityRegistry not deployed');
    }

    // Encode contract call
    const callData = entityRegistryIface.encodeFunctionData('registerNumberedEntitiesBatch', [encodedBoards]);
    const gasLimit = BigInt(Math.min(Number(BLOCK_GAS_LIMIT), 5_000_000 + encodedBoards.length * 400_000));
    const { tx, result } = await this.runTxWithNonce(this.deployerAddress, (currentNonce) =>
      createLegacyTx({
        to: entityRegistryAddress,
        gasLimit,
        gasPrice: 10n,
        data: hexToBytes(callData as `0x${string}`),
        nonce: currentNonce,
      }, { common: this.common }).sign(this.deployerPrivKey));

    if (result.execResult.exceptionError) {
      throw new Error(`registerNumberedEntitiesBatch failed: ${this.describeEntityRegistryRevert(result)}`);
    }

    // Decode return value - array of uint256 entity numbers
    const decoded = entityRegistryIface.decodeFunctionResult('registerNumberedEntitiesBatch', result.execResult.returnValue);
    const entityNumbers = (decoded[0] as bigint[]).map((n: bigint) => Number(n));
    const txHash = bytesToHex(tx.hash());
    await this.emitEvents(result.execResult.logs || [], txHash);

    console.log(`[BrowserVM] registerNumberedEntitiesBatch: ${encodedBoards.length} entities → [${entityNumbers.join(',')}]`);
    return {
      entityNumbers,
      txHash,
    };
  }

  /**
   * Register numbered entities with explicit validator keys.
   * Creates boards with signer addresses as sole validators.
   * The provider has no RuntimeReplica and therefore must never resolve numeric aliases
   * through process-global key state.
   * @returns Array of assigned entity numbers
   */
  async registerEntitiesWithSigners(
    signers: Array<{ signerId: string; privateKey: string }>,
  ): Promise<number[]> {
    const encodedBoards: string[] = [];
    const boardHashes: string[] = [];

    for (const { signerId, privateKey } of signers) {
      // Board with the signer EOA as sole validator; abi.encode(Board) is the
      // on-chain registration input and keccak256 of it is the board hash.
      const validatorAddress = new ethers.Wallet(privateKey).address;
      const encodedBoard = encodeSingleSignerBoard(validatorAddress);
      const boardHash = hashBoard(encodedBoard);
      encodedBoards.push(encodedBoard);
      boardHashes.push(boardHash);

      console.log(`[BrowserVM] Entity ${signerId}: validator=${validatorAddress}`);
      console.log(`[BrowserVM]   boardHash=${boardHash}`);
    }

    // Register all entities in batch
    const result = await this.registerNumberedEntitiesBatch(encodedBoards);
    const entityNumbers = result.entityNumbers;

    // Verify registration by checking stored boardHashes
    for (let i = 0; i < entityNumbers.length; i++) {
      const entityNum = entityNumbers[i];
      if (entityNum === undefined) continue;
      const entityId = '0x' + entityNum.toString(16).padStart(64, '0');
      const signer = signers[i];
      if (!signer) throw new Error(`BROWSERVM_ENTITY_SIGNER_MISSING:index=${i}`);
      this.registerEntityWallet(entityId, signer.privateKey);
      const info = await this.getEntityInfo(entityId);
      console.log(`[BrowserVM]   Verified entity ${entityNum}: stored boardHash=${info.currentBoardHash?.slice(0, 18)}...`);
      if (info.currentBoardHash !== boardHashes[i]) {
        throw new Error(
          `BROWSERVM_ENTITY_BOARD_HASH_MISMATCH:entity=${entityId}:` +
          `expected=${String(boardHashes[i])}:actual=${String(info.currentBoardHash)}`,
        );
      }
    }

    return entityNumbers;
  }

}
