import type { JBatch } from '../jurisdiction/machine/batch';
import type { EntityRegistryActionJTxData } from './entity-registry-actions';

export type EvmFeeLimits = { maxFeePerGasWei: string; maxPriorityFeePerGasWei: string };
export type EvmFeeAuthorization = EvmFeeLimits & { signature: string };

type RegistrationEvidenceBody = {
  version: 1;
  source: 'FoundationBootstrapped' | 'EntityRegistered';
  stackKey: string;
  entityId: string;
  boardHash: string;
  activationHeight: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  emitter: string;
  topics: string[];
  data: string;
  rawLogDigest: string;
  receiptLogIndex: number;
  observedThroughHeight: number;
  observedTipBlockHash: string;
  observedHeadHeight: number;
  confirmationDepth: number;
  witnessRuntimeId: string;
  witnessSignature: string;
};

export type CertifiedRegistrationEvidence = RegistrationEvidenceBody & (
  | {
      receiptKind?: never;
      receiptsRoot: string;
      encodedReceipt: string;
      receiptProofNodes: string[];
    }
  | {
      /** Configured RPC observation; neither a receipt trie nor an execution proof. */
      receiptKind: 'tron-rpc-attested';
      chainId: number;
      rpcEndpointHash: string;
      finality: 'tron-solidified';
      receiptsRoot?: never;
      encodedReceipt?: never;
      receiptProofNodes?: never;
    }
);

export type JAdapterFailureCategory = 'transient' | 'terminal';

/** Structured external-adapter failure retained across Runtime WAL replay. */
export type JAdapterFailure = {
  category: JAdapterFailureCategory;
  code: string;
  message: string;
};

/**
 * JReplica = Jurisdiction replica (J-Machine EVM state)
 * Contains optional stateRoot for BrowserVM time travel + decoded contracts for UI.
 * RPC-backed jurisdictions are external machines; do not fake a bytes32 root.
 */
export interface JReplica {
  disputeReferences?: import('../protocol/dispute/reference-state').DisputeReferenceState;
  name: string;                           // "ethereum", "base", "simnet"
  blockNumber: bigint;                    // Current J-block height
  stateRoot: Uint8Array | null;           // 32 bytes for BrowserVM time travel; null for RPC/external roots
  mempool: JTx[];                         // Pending settlement txs

  // Block creation delay (ms-based for universal timing)
  // Creates visual delay where batches sit in mempool as yellow cubes
  blockDelayMs: number;                   // Delay in ms before processing mempool (default: 300)
  blockTimeMs?: number;                   // Settlement-chain block time estimate used for cross-j wall-clock deadlines
  lastBlockTimestamp: number;             // Timestamp (ms) of last block creation
  blockReady?: boolean;                   // True when mempool has items and blockDelayMs elapsed

  // RPC endpoints for this jurisdiction (preferred for j-watcher + batch broadcast)
  rpcs?: string[];
  // Canonical chain id. Active providers must match it before attachment.
  chainId?: number;
  /** Trusted watcher finality policy persisted with validator-local receipt evidence. */
  watcherConfirmationDepth?: number;
  /** Native-only authority policy; absent means receipt MPT is required. */
  watcherReceiptCommitment?: 'tron-rpc-attested';
  /** Committed token registry used by authenticated receipt filtering. */
  tokenRegistry?: Array<{
    symbol: string;
    name: string;
    address: string;
    decimals: number;
    tokenId: number;
    tokenType: 0 | 1 | 2;
    externalTokenId: bigint;
  }>;
  /**
   * USD reference assets the stack's signed configuration pins, verified against
   * `tokenRegistry` when this replica was created (`verifyUsdReferenceTokens`).
   * Fixed for the replica's life; the watcher never changes it.
   */
  usdReferenceTokens?: import('../protocol/config/jurisdiction-config').UsdReferenceToken[];

  // Visual position (for 3D rendering)
  position: { x: number; y: number; z: number };

  entityRegistryDeploymentBlock?: number;

  // The single persisted source for this jurisdiction's on-chain stack.
  // Adapters project whatever address shape they need from here; nothing
  // outside this record may carry a second copy.
  contracts?: {
    depository?: string;
    entityRegistry?: string;
    account?: string;
    clauseEvaluator?: string;
  };
}

/** J-Machine transaction (settlement layer) */
export type JTx =
  | {
      /** Publish a cross-j witness in this chain's registry. Anyone may, so it needs no Hanko. */
      type: 'hashLadderReveal';
      entityId: string;
      data: {
        registration: JBatch['hashLadderRegistrations'][number];
        /** Pays the gas. */
        signerId: string;
        runtimeSubmitAttempt?: { attemptId: string; attemptNumber: number; attemptedAt: number; eligibleAt: number };
      };
      /** Not sent before this moment. */
      timestamp: number;
    }
  | {
      type: 'batch'; // ALL J-operations go through batch (matches Depository.processBatch)
      entityId: string;
      data: {
        batch: JBatch;
        hankoSignature?: string; // Quorum hanko (attached post-commit by entity consensus)
        batchHash?: string; // Hash of encoded batch (for hanko signing)
        encodedBatch?: string; // ABI-encoded batch (for on-chain submission)
        entityNonce?: number; // Entity nonce used for this batch
        /** Deterministic Entity broadcast generation; never ABI-encoded. */
        batchGeneration?: number;
        feeOverrides?: {
          gasBumpBps?: number;
          maxFeePerGasWei?: string;
          maxPriorityFeePerGasWei?: string;
        };
        batchSize: number;
        signerId?: string;
        /** Runtime-local WAL attempt metadata. Never ABI-encoded. */
        runtimeSubmitAttempt?: {
          attemptId: string;
          attemptNumber: number;
          attemptedAt: number;
          batchGeneration: number;
          /** Exact signed wire accepted before an external broadcast; hash is derived. */
          rawTransaction?: string;
          /** Signed siblings survive retries/recovery until authenticated batch retirement. */
          competingTransactions?: string[];
          /** Payer-authorized absolute ceilings; never raised by RPC feedback or Entity bumps. */
          evmFeeLimits?: EvmFeeLimits;
          feeBumpedAt?: number;
          requestedGasBumpBps?: number;
        };
      };
      timestamp: number;
      expectedJBlock?: number; // Expected j-block height (for replay protection)
    }
  | {
      type: 'mint'; // Admin/debug function for minting reserves
      entityId: string;
      data: {
        entityId: string;
        tokenId: number;
        amount: bigint;
      };
      timestamp: number;
    }
  | {
      type: 'debtEnforcement'; // Drain FIFO debt from Depository reserves.
      entityId: string;
      data: {
        tokenId: number;
        maxIterations: bigint;
        signerId?: string;
      };
      timestamp: number;
    }
  | {
      type: 'entityRegistryTransfer';
      entityId: string;
      data: EntityRegistryActionJTxData;
      timestamp: number;
    }
  | {
      type: 'entityRegistryReleaseControlShares';
      entityId: string;
      data: EntityRegistryActionJTxData;
      timestamp: number;
    }
  | {
      type: 'entityRegistryCancelAction';
      entityId: string;
      data: EntityRegistryActionJTxData;
      timestamp: number;
    }
  | {
      type: 'entityRegistryProposeControlBoard';
      entityId: string;
      data: {
        targetEntityId: string;
        newBoardHash: string;
        boardEpoch: bigint;
        actionNonce: bigint;
        proposalHash: string;
        supporterVotes: Array<{ entityId: string; hankoSignature?: string }>;
        signerId?: string;
        authority?: 0 | 1;
        /** Runtime-local durable submission identity. Never ABI-encoded. */
        runtimeSubmitAttempt?: {
          attemptId: string;
          attemptNumber: number;
          attemptedAt: number;
          eligibleAt: number;
        };
      };
      timestamp: number;
    }
  | {
      type: 'entityRegistryActivateBoard';
      entityId: string;
      data: { targetEntityId: string; signerId?: string };
      timestamp: number;
    };
