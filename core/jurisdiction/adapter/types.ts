import type { TronExpiryEvidence, TronPrices } from './operations/tron-authority';
/**
 * JAdapter Types
 * @license AGPL-3.0
 */

import type { Provider, Signer } from 'ethers';
import type { Address } from '@ethereumjs/util';
import type { BrowserVmStoredReceipt } from './browservm/browservm-state';
import type { Court, Depository, EntityRegistry, ClauseEvaluator } from '../../../jurisdictions/typechain-types/index.ts';
import type { BrowserVMState, RuntimeReplica } from '../../runtime/types';
import type { JEvent, JEventIngress } from '../../types/jurisdiction-events';
export type { JEvent, JEventIngress };
import type { EntityProvenValues } from './rpc/state-anchor/rpc-proven-values-root';
import type { JAdapterFailure, JReplica, JTx } from '../../types/jurisdiction-runtime';
import type { HashLadderRegistration } from '../machine/batch';

export type JAdapterMode = 'browservm' | 'anvil' | 'rpc' | 'tron';

export type JAdapterReplicaConnection = Partial<JReplica>;

export interface JAdapterConfig {
  mode: JAdapterMode;
  chainId: number;
  replacementMinimumBumpBps?: number;
  /** Absolute automatic EVM fee ceiling in wei; default is 4x initial max fee. */
  evmFeeCeilingWei?: string;
  rpcUrl?: string;                    // Required for anvil/rpc
  tronFullHost?: string;              // Required for TRON writes; defaults from rpcUrl
  tronSolidityHost?: string;          // Native nodes expose finalized HTTP on a separate port
  tronApiKey?: string;                // Server-side TronGrid API key
  stateFile?: string;                 // Anvil: --load-state, BrowserVM: import path
  privateKey?: string;                // Signer key (required for non-dev RPC chains)
  watchOnly?: boolean;                // Explicit read/import adapter without a default signer
  watchPollMs?: number;               // Optional watcher polling interval override
  confirmationDepth?: number;         // Optional event finality depth override
  txWaitTimeoutMs?: number;           // Optional tx wait timeout override
  txWaitConfirms?: number;            // Optional tx.wait confirmations override
  fromReplica?: JAdapterReplicaConnection; // Connect to an already deployed stack
  browserVMState?: BrowserVMState;    // Import BrowserVM state directly
  /**
   * Tokens `deployStack` lists on a local development chain. Absent lists the
   * development catalog through the local admin lane; `none` lists nothing, so
   * the caller lists every token through the Foundation lane as production does.
   */
  devGenesisTokens?: 'none';
}

export interface JAdapterAddresses {
  account: string;
  depository: string;
  entityRegistry: string;
  clauseEvaluator: string;
}

export interface JTokenInfo {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  tokenId: number;
  tokenType: 0 | 1 | 2;
  externalTokenId: bigint;
}

export interface JWalletAllowanceRead {
  tokenAddress: string;
  spender: string;
}

export interface JWalletSnapshotRequest {
  owner: string;
  tokenAddresses: string[];
  allowances?: JWalletAllowanceRead[];
  includeNativeBalance?: boolean;
  blockTag?: number | string;
}

export interface JWalletSnapshot {
  nativeBalance: bigint | null;
  tokenBalances: bigint[];
  allowances: bigint[];
  tokenErrors?: Array<{ tokenAddress: string; error: string }>;
  allowanceErrors?: Array<{ tokenAddress: string; spender: string; error: string }>;
}

export interface JReserveMint {
  entityId: string;
  tokenId: number;
  amount: bigint;
}

export type SnapshotId = string;

export type JPreparedTransaction = Readonly<{
  rawTransaction: string;
  transactionHash: string;
  transactionNonce: number;
}>;

export type JPreparedTransactionAcceptance = 'accepted' | 'rejected';

export interface JAdapter {
  readonly mode: JAdapterMode;
  readonly chainId: number;
  /** Configure at least the RPC node txpool price-bump percentage, in basis points. */
  readonly replacementMinimumBumpBps?: number;
  /** A batch that asks for a higher price of gas is never signed. */
  readonly maxFeePerGasWei?: bigint;
  readonly evmFeeCeilingWei?: string;
  readonly provider: Provider;
  readonly signer: Signer;

  // Typechain contracts
  readonly account: Court;
  readonly depository: Depository;
  readonly entityRegistry: EntityRegistry;
  readonly clauseEvaluator: ClauseEvaluator;
  readonly addresses: JAdapterAddresses;
  /** Trusted chain-derived first block containing EntityRegistry bytecode. */
  readonly entityRegistryDeploymentBlock: number;

  // Lifecycle
  deployStack(): Promise<void>;
  snapshot(): Promise<SnapshotId>;
  revert(snapshotId: SnapshotId): Promise<void>;
  dumpState(): Promise<BrowserVMState | string>;
  loadState(state: BrowserVMState | string): Promise<void>;

  // Events
  processBlock(): Promise<JEvent[]>;

  // Reads
  /** Native resource prices in SUN, available on TRON even with a watch-only adapter. */
  getTronPrices?(): Promise<TronPrices>;
  getReserves(entityId: string, tokenId: number): Promise<bigint>;
  getCollateral(entity1: string, entity2: string, tokenId: number): Promise<bigint>;
  getAccountInfo(entityId: string, counterpartyId: string): Promise<{
    nonce: bigint;
    disputeHash: string;
    disputeTimeout: bigint;
  }>;
  getEntityNonce(entityId: string): Promise<bigint>;
  /** Exact receipt proof for a previously submitted sealed Depository batch. */
  hasProcessedBatch?(
    entityId: string,
    batchHash: string,
    entityNonce: bigint,
  ): Promise<boolean>;
  /** Trusted chain state for EntityRegistry quorum-action reconciliation. */
  getEntityRegistryActionNonce?(entityId: string): Promise<bigint>;
  /** Exact canonical receipt for one consumed EntityRegistry action nonce. */
  getEntityRegistryActionReceipt?(entityId: string, actionNonce: bigint): Promise<JEvent | null>;
  isEntityRegistered(entityId: string): Promise<boolean>;
  getTokenRegistry(refresh?: boolean): Promise<JTokenInfo[]>;
  readWalletSnapshot(request: JWalletSnapshotRequest): Promise<JWalletSnapshot>;
  /**
   * Reserve one EOA nonce through signing and the caller's durable acceptance.
   * Release the EOA queue before broadcast, mining, and evidence ingestion.
   */
  /** Bind the single live Runtime owner; read its committed reservations on every allocation. */
  setPendingSignedTransactionSource(read: (() => readonly string[]) | null): void;
  broadcastPreparedTransaction(rawTransaction: string): Promise<string>;
  /** Native RPC-attested finalized absence; never an Ethereum proof. */
  getTronExpiryEvidence?(rawTransaction: string): Promise<TronExpiryEvidence | null>;
  prepareDurableTransaction(
    signerPrivateKey: Uint8Array,
    request: Readonly<{ to: string; data: string; value: bigint }>,
    accept: (prepared: JPreparedTransaction) => Promise<JPreparedTransactionAcceptance>,
  ): Promise<JPreparedTransaction>;
  getErc20Balance(tokenAddress: string, owner: string): Promise<bigint>;
  getErc20Balances(tokenAddresses: string[], owner: string): Promise<bigint[]>;
  getErc20Allowance(tokenAddress: string, owner: string, spender: string): Promise<bigint>;
  getEthBalance?(owner: string): Promise<bigint>;
  getDebts?(entityId: string, tokenId: number): Promise<Array<{ amount: bigint; creditor: string }>>;
  // Writes - Core Operations
  processBatch(entityId: string, encodedBatch: string, hankoData: string, nonce: bigint): Promise<JBatchReceipt>;
  /** Pay the Entity's debts from its reserve, oldest first. Anyone may: the key, when given, only pays the gas. */
  enforceDebts(
    entityId: string,
    tokenId: number,
    maxIterations?: number | bigint,
    signerPrivateKey?: Uint8Array,
  ): Promise<void>;
  /** Write a hash-ladder reveal into this chain's registry. Anyone may: the key only pays the gas. */
  registerHashLadderReveal(signerPrivateKey: Uint8Array, registration: HashLadderRegistration): Promise<string>;

  // Writes - Testing/Debug (may be no-op on mainnet)
  debugFundReserves(entityId: string, tokenId: number, amount: bigint): Promise<JEvent[]>;
  debugFundReservesBatch(mints: JReserveMint[]): Promise<JEvent[]>;

  // Writes - Deposits (user deposits ERC20 to their entity reserves)
  externalTokenToReserve(
    signerPrivateKey: Uint8Array,
    entityId: string,
    tokenAddress: string,
    amount: bigint,
    options?: {
      tokenType?: number;
      externalTokenId?: bigint;
      internalTokenId?: number;
    }
  ): Promise<JEvent[]>;
  approveErc20(
    signerPrivateKey: Uint8Array,
    tokenAddress: string,
    spender: string,
    amount: bigint,
    options?: {
      entityId?: string;
      tokenId?: number;
    },
  ): Promise<JEvent[]>;
  transferNative(
    signerPrivateKey: Uint8Array,
    to: string,
    amount: bigint,
  ): Promise<string>;
  fundSignerWallet?(address: string, amount?: bigint, tokenSymbol?: string): Promise<void>;

  // === High-level J-tx submission (unified interface for all modes) ===
  // Handles encoding, signing, and execution. Events arrive via j-watcher → next frame.
  submitTx(jTx: JTx, options: {
    env: RuntimeReplica;           // Runtime env (for hanko signing)
    signerId?: string;  // Which signer to use for hanko
    signerPrivateKey?: Uint8Array;
    timestamp?: number; // Block timestamp (scenarioMode)
    /** Sign only, holding the nonce until the Runtime accepts these bytes in its WAL. */
    prepareOnly?: (prepared: JPreparedTransaction) => Promise<JPreparedTransactionAcceptance>;
    /** Signed wires that compete with this batch for one Entity nonce, so the new wire may take the nonce of one. */
    competingWires?: readonly string[];
  }): Promise<JSubmitResult>;

  // === J-Watcher integration ===
  // Starts feeding J-events back to runtime mempool. Same object handles submit + watch.
  followEntity?(entityId: string): import('./events/entity-inbox').EntityInbox;
  startWatching(env: RuntimeReplica): void;
  isWatching(): boolean;
  stopWatching(): void;
  /** Invalidates ingress synchronously, then waits for the current external poll to unwind. */
  stopWatchingAndWait(): Promise<void>;
  /**
   * Starts the next scan at once, or right after the one that runs now, instead of at the next interval: the Runtime
   * committed something that this watcher has not looked for yet. Only a running watcher that schedules itself obeys;
   * a scenario polls by hand.
   */
  wakeWatcher(): void;
  // Immediate poll for scenarios (no-op if watcher not started)
  pollNow?(): Promise<void>;
  /** Authenticated watcher progress that may be newer than the durable WAL cursor. */
  getWatcherScanProgress?(): {
    scannedThroughHeight: number;
  };
  /** When this watcher last read a new block to its end, counted from its start. Null while it does not watch. */
  getHeadMovedAtMs?(): number | null;
  /** Certified block whose hash disagreed with the RPC during this watcher's canonical audit. */
  getFinalizedHistoryConflictHeight?(): number | null;
  /** Settles when this watcher stopped for good. A page outlives it, so the wallet must tell the person. */
  watcherHalted?(): Promise<void>;
  /** Per-Entity proven-values roots (fold == storage) of the last canonical audit. Observation only. */
  getWatcherProvenValues?(): EntityProvenValues[];

  // BrowserVM-specific (returns null for RPC mode)
  getBrowserVM(): BrowserVMProvider | null;
  /** Deterministic clock control is available only on in-process simulation adapters. */
  setBlockTimestamp?(timestamp: number): void;
  setQuietLogs?(quiet: boolean): void;
  registerEntityWallet?(entityId: string, privateKey: string): void;
  captureStateRoot?(): Promise<Uint8Array | null>;
  getCurrentBlockNumber?(): Promise<number>;
  getFinalityDepth?(): number;
  /**
   * TRON only, where a call to the contract would answer from the pending state. `refBlock` names the block of both answers,
   * if it is one: the last two bytes of its height and eight bytes of its hash.
   */
  readSolidRevealSlot?(ladderHash: string): Promise<{ ratio: number; block: number; refBlock: string | undefined }>;
  syncRuntimeState?(
    accountPairs: Array<{ entityId: string; counterpartyId: string }>,
    tokenIds: number[],
  ): Promise<{
    collaterals: Map<string, Map<number, { collateral: bigint; ondelta: bigint }>>;
    blockNumber: bigint;
  } | null>;

  // Cleanup
  close(): Promise<void>;
}

// Result from submitTx
export interface JSubmitResult {
  success: boolean;
  txHash?: string;
  blockNumber?: number;
  events?: JEvent[];
  error?: string;
  failure?: JAdapterFailure;
}

interface SettlementDiff {
  tokenId: number;
  leftDiff: bigint;
  rightDiff: bigint;
  collateralDiff: bigint;
  ondeltaDiff?: bigint;
}

// Receipt for processBatch
export interface JBatchReceipt {
  txHash: string;
  blockNumber: number;
  events: JEvent[];
}

// Forward declare BrowserVMProvider (avoid circular import)
export interface BrowserVMProvider {
  processBatch(entityId: string, encodedBatch: string, hankoData: string, nonce: bigint): Promise<unknown[]>;
  enforceDebts(entityId: string, tokenId: number, maxIterations?: number | bigint): Promise<void>;
  setBlockTimestamp(timestamp: number): void;
  getBlockNumber(): bigint;
  mineEmptyBlock(timestampMs?: number): Promise<number>;
  getChainId(): bigint;
  getDepositoryAddress(): string;
  getEntityRegistryAddress(): string;
  getAccountAddress(): string;
  debugFundReserves(entityId: string, tokenId: number, amount: bigint): Promise<unknown[]>;
  serializeState(): Promise<BrowserVMState>;
  restoreState(state: BrowserVMState): Promise<void>;
  onAny(callback: (events: unknown[]) => void): () => void;
  getCollateral(entityId: string, counterpartyId: string, tokenId: number): Promise<{ collateral: bigint; ondelta: bigint }>;
  getReserves(entityId: string, tokenId: number): Promise<bigint>;
  getEthBalance?(owner: string): Promise<bigint>;
  getDebts?(entityId: string, tokenId: number): Promise<Array<{ amount: bigint; creditor: string }>>;
  timeTravel?(stateRoot: Uint8Array): Promise<void>;
  getAccountInfo?(
    entityId: string,
    counterpartyId: string,
  ): Promise<{ nonce: bigint; disputeHash: string; disputeTimeout: bigint }>;
  getEntityNonce(entityId: string): Promise<bigint>;
  signSettlement(
    initiatorEntityId: string,
    counterpartyEntityId: string,
    diffs: SettlementDiff[],
    forgiveDebts?: Array<{ leftIsDebtor: boolean; tokenId: number; debtIndex: number; createdSeq: bigint }>
  ): Promise<string>;
}

export type BrowserVmEthersProviderTarget = {
  runReadOnlyCall(request: Parameters<BrowserVmEthersProviderTarget['vm']['evm']['runCall']>[0]):
    ReturnType<BrowserVmEthersProviderTarget['vm']['evm']['runCall']>;
  runExclusiveVmOperation<T>(operation: () => Promise<T>): Promise<T>;
  vm: {
    stateManager: {
      getAccount(address: Address): Promise<{ nonce?: bigint; balance?: bigint } | null | undefined>;
      getCode(address: Address): Promise<Uint8Array>;
      checkpoint(): Promise<void>;
      revert(): Promise<void>;
    };
    evm: {
      runCall(request: {
        to: Address;
      caller: Address;
      data: Uint8Array;
      gasLimit: bigint;
      value?: bigint;
      }): Promise<{ execResult: { exceptionError?: unknown; returnValue: Uint8Array; executionGasUsed: bigint } }>;
    };
  };
  deployerAddress: Address;
  executeSignedTx(signedTransaction: string): Promise<string>;
  getTransactionReceipt(hash: string): BrowserVmStoredReceipt | null;
  getBlockLogOffset(receipt: BrowserVmStoredReceipt): number;
  getBlockGasLimit(): bigint;
  getLogs?(filter: unknown): unknown[];
  getBlockHash?(): string;
  getBlockNumber?(): bigint | number;
  getBlockTimestamp?(): number;
  getChainId(): bigint | number;
  mineEmptyBlock?(timestampMs?: number): Promise<number>;
};
