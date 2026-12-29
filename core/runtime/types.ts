import type { EvmFeeEvidence } from './j-submit/evm/evm-fees';
import type { TronExpiryEvidence } from '../jurisdiction/adapter/operations/tron-authority';
import type { Level } from 'level';
import type { RuntimeP2P } from '../node/network/p2p/p2p';
import type { RuntimeOverlayRecord } from '../types/account';
import type { FrameLogEntry, LogCategory } from '../types/logging';
import type {
  EvmFeeAuthorization,
  CertifiedRegistrationEvidence,
  JAdapterFailure,
  JReplica,
  JTx,
} from '../types/jurisdiction-runtime';
import type { CertifiedBoardNodeStore } from '../types/entity-board-registry';
import type {
  RecordEntityRegistryActionSubmitResultData,
  RetryEntityRegistryActionData,
} from '../types/entity-registry-actions';
import type {
  ConsensusConfig,
  EntityInput,
  EntityReplica,
} from '../entity/types';
/**
 * Runtime machine State, Input, Tx, routing envelopes, and local infrastructure.
 *
 * Entity, Account, Jurisdiction, and protocol types stay in their owner
 * modules. This file may import child-layer types to compose RuntimeReplica, but
 * it must never re-export them as a neutral convenience barrel.
 */

import type { GossipLayer } from './envelope/gossip/layer';
import type { EntityInfraContext, FailedEntityProposal } from '../types/entity/infra-context';
import type { Profile } from '../entity/profile';
import type { RuntimeP2PConfig } from './envelope/p2p-types';
import type { RevealCarrier } from './registration/reveal-carrier';
import type { BookState } from '../books/swap/core';

import type { RuntimeSecurityIncident } from '../protocol/errors/security-incident';
import type { PersistedAccountSnapshot } from '../node/storage/schema/account-layout';
import type { PersistedEntitySnapshot } from '../node/storage/schema/entity/layout';

export interface RuntimeInput {
  runtimeTxs: RuntimeTx[];
  entityInputs: EntityInput[];
  jInputs?: JInput[]; // J-layer inputs (queue to J-mempool)
  timestamp?: number | undefined; // External ingress timestamp seed (ms) for this runtime input batch
  queuedAt?: number | undefined; // When first queued into runtime mempool (ms)
  /** Written only into the WAL's applied input; an ingress input never carries it. */
  failedEntityProposals?: FailedEntityProposal[];
}

/**
 * Post-WAL operational counters derived only from committed Runtime events.
 * They are observability, never consensus State or replay authority.
 */
export type RuntimeEntityMetricStats = Readonly<{
  acceptedPayments: number;
  completedPayments: number;
  matchedSwaps: number;
  updatedAtRuntimeHeight: number;
}>;

/** How often one Entity of this Runtime refused a payment or an order for the same reason. */
export type RuntimeRefusal = { what: 'payment' | 'swap'; why: string; count: number };

import type { JInput } from '../jurisdiction/machine/input';

export type JurisdictionImportRequest = {
  name: string;
  chainId: number;
  ticker: string;
  rpcs: string[];
  /** Trusted provisioning receipt height; RPC import never probes pruned historical state. */
  entityRegistryDeploymentBlock?: number;
  blockTimeMs?: number;
  rpcPolicy?: 'single' | 'failover' | { mode: 'quorum'; min: number };
  /**
   * How the watcher finds our events. 'event-list', the default, trusts the node to list them and reads only their
   * blocks. 'every-block' reads each block and costs days after a week offline: it is meant for an own node. Nothing
   * proves that a list is complete: a node can hide a block, and only a second node or 'every-block' shows it.
   */
  watcherReads?: 'event-list' | 'every-block';
  contracts?: {
    depository?: string;
    entityRegistry?: string;
    account?: string;
    clauseEvaluator?: string;
  };
  tokens?: Array<{
    symbol: string;
    decimals: number;
    initialSupply?: bigint;
  }>;
};

export type PendingJurisdictionImport = {
  importId: string;
  requestHash: string;
  request: JurisdictionImportRequest;
};

/** Last failed materialization of a pending import intent; retryAt null = rejected, not retried. */
export type JurisdictionImportFailure = {
  category: 'transient' | 'rejected';
  code: string;
  message: string;
  failures: number;
  retryAt: number | null;
};

type NumberedRegistrationEntityOwnership =
  | Readonly<{
      /** This Runtime only pays the on-chain registration and imports no replica. */
      localSignerId: null;
      entitySeed: null;
    }>
  | Readonly<{
      /** Local validator whose signer key is already installed in this Runtime. */
      localSignerId: string;
      /**
       * Canonical shared 64-byte Entity seed. Every validator importing this
       * Entity must receive these exact bytes or the import fails loudly.
       */
      entitySeed: string;
    }>;

type NumberedRegistrationDefinitionBase = Readonly<{
  name: string;
  validators: ReadonlyArray<string | Readonly<{ name: string; weight: number | bigint }>>;
  threshold: bigint;
  profileName?: string;
  position?: { x: number; y: number; z: number; jurisdiction?: string };
}>;

export type NumberedRegistrationDefinition =
  NumberedRegistrationDefinitionBase & NumberedRegistrationEntityOwnership;

type NumberedRegistrationCommandEntity = Readonly<
  Omit<NumberedRegistrationDefinitionBase, 'validators'> & {
    validators: ReadonlyArray<Readonly<{ name: string; weight: number }>>;
  } & NumberedRegistrationEntityOwnership
>;

export type NumberedRegistrationCommand = Readonly<{
  jurisdictionRef: string;
  payerSignerId: string;
  entities: readonly NumberedRegistrationCommandEntity[];
}>;

export type NumberedRegistrationCommandResult = Readonly<{
  intentId: string;
  transactionHash: string;
  committedHeight: number;
  entities: ReadonlyArray<Readonly<{
    config: ConsensusConfig;
    entityNumber: number;
    entityId: string;
    localSignerId: string | null;
    isProposer: boolean;
    imported: boolean;
  }>>;
}>;

type NumberedRegistrationEntityPlan = Readonly<{
  name: string;
  boardHash: string;
  /** abi.encode(Board) preimage; EntityRegistry validates it on chain and hashes it to boardHash. */
  encodedBoard: string;
  config: ConsensusConfig;
  profileName?: string;
  position?: { x: number; y: number; z: number; jurisdiction?: string };
}> & NumberedRegistrationEntityOwnership;

export type NumberedRegistrationRequest = {
  version: 1;
  intentId: string;
  stackKey: string;
  payerSignerId: string;
  entityRegistryAddress: string;
  entities: NumberedRegistrationEntityPlan[];
};

export type PendingNumberedRegistration = {
  status: 'pending';
  request: NumberedRegistrationRequest;
  requestHash: string;
  rawTransaction: string;
  transactionHash: string;
  transactionNonce: number;
};

export type ReplaceNumberedRegistrationData = {
  intentId: string;
  requestHash: string;
  previousTransactionHash: string;
  rawTransaction: string;
  evidence: TronExpiryEvidence;
};

export type CompletedNumberedRegistration = {
  status: 'completed';
  intentId: string;
  requestHash: string;
  transactionHash: string;
  results: Array<{
    entityNumber: number;
    entityId: string;
    registrationBlock: number;
    evidenceHash: string;
  }>;
};

type QuarantinedNumberedRegistration = Omit<PendingNumberedRegistration, 'status'> & {
  status: 'quarantined';
  reason: string;
};

export type NumberedRegistrationRecord =
  | PendingNumberedRegistration
  | CompletedNumberedRegistration
  | QuarantinedNumberedRegistration;

export type ResolveNumberedRegistrationData =
  | ({ kind: 'completed' } & Omit<CompletedNumberedRegistration, 'status'>)
  | {
      kind: 'quarantined';
      intentId: string;
      requestHash: string;
      transactionHash: string;
      reason: string;
    };

export type JurisdictionImportResult = {
  importId: string;
  requestHash: string;
  name: string;
  chainId: number;
  ticker: string;
  rpcs: string[];
  blockTimeMs?: number;
  blockNumber: string;
  stateRoot: string | null;
  watcherConfirmationDepth: number;
  watcherLogQuorum?: number;
  watcherReads?: 'every-block';
  watcherReceiptCommitment?: 'tron-rpc-attested';
  tokenRegistry: import('../jurisdiction/adapter/types').JTokenInfo[];
  /** Signed reference rows of the stack, verified against `tokenRegistry`. */
  usdReferenceTokens: import('../protocol/config/jurisdiction-config').UsdReferenceToken[];
  entityRegistryDeploymentBlock: number;
  contracts: {
    depository: string;
    entityRegistry: string;
    account: string;
    clauseEvaluator: string;
  };
  browserVMState?: BrowserVMState;
};

export type RuntimeTx =
  | {
      /** Local-only WAL marker that forces one isolated materialized checkpoint frame. */
      type: 'checkpointBarrier';
      data: Record<string, never>;
    }
  | {
      /** Local-only replayable marker; commits remote command replay protection with its effects. */
      type: 'recordRuntimeAdapterCommand';
      data: {
        laneId: string;
        sequence: number;
        commandId: string;
        inputHash: string;
        /** Null only for a vault-owner lane; capability lanes always expire. */
        expiresAtMs: number | null;
      };
    }
  | {
      /** Durable exact signed transaction; broadcast retries must reuse these bytes. */
      type: 'recordNumberedRegistrationIntent';
      data: PendingNumberedRegistration;
    }
  | {
      /** Native expired-wire replacement after RPC-attested finalized absence. */
      type: 'replaceNumberedRegistrationIntent';
      data: ReplaceNumberedRegistrationData;
    }
  | {
      /** Atomic terminal transition after exact imports, or fail-closed nonce quarantine. */
      type: 'resolveNumberedRegistrationIntent';
      data: ResolveNumberedRegistrationData;
    }
  | {
      /** Internal-only authenticated settlement-chain registration authority. */
      type: 'recordAuthenticatedJAuthority';
      data: CertifiedRegistrationEvidence;
    }
  | {
      type: 'importReplica';
      entityId: string;
      signerId: string;
      data: {
        config: ConsensusConfig;
        isProposer: boolean;
        /**
         * Canonical 64-byte Entity seed committed through the Runtime WAL by owner decision.
         * Disclosure of a WAL/export therefore compromises the Entity key and historical onions.
         */
        entitySeed: string;
        profileName?: string;
        position?: { x: number; y: number; z: number; jurisdiction?: string };
        /**
         * Set for a seat or an observer that joins by invitation: 1 when the company has a certified frame, else 0. With
         * 1 it signs nothing before it has the full state after such a frame (entity/consensus/authority/member-sync.ts).
         */
        signsFrom?: number;
      };
    }
  | {
      type: 'observeJRange';
      data: {
        entityId: string;
        signerId: string;
        jurisdictionRef: string;
        scannedThroughHeight: number;
        tipBlockHash: string;
        coveredFrom?: number;
        headers?: import('../types/jurisdiction-events').ValidatorJBlockHeader[];
        blocks: import('../types/jurisdiction-events').ValidatorJEventBlock[];
      };
    }
  | {
      /** Internal-only, WAL-replayable publication of an authenticated watcher cursor. */
      type: 'advanceJWatcherCursor';
      data: {
        disputeReferences?: import('../protocol/dispute/reference-state').DisputeReferenceState;
        registeredTokens?: import('../jurisdiction/adapter/types').JTokenInfo[];
        depositoryAddress: string;
        chainId: number;
        blockNumber: number;
      };
    }
  | {
      type: 'rewindJHistory';
      data: {
        entityId: string;
        signerId: string;
        jurisdictionRef: string;
        conflictingHeight: number;
        conflictingBlockHash: string;
      };
    }
  | {
      /** Validator-local, WAL-replayable intent to submit one committed J batch. */
      type: 'retryJSubmit';
      data: {
        entityId: string;
        signerId: string;
        jurisdictionName: string;
        batchHash: string;
        entityNonce: number;
        batchGeneration: number;
        feeOverrides?: Extract<JTx, { type: 'batch' }>['data']['feeOverrides'];
      };
    }
  | {
      /** Signed batch bytes owned by the existing committed pending J outbox. */
      type: 'recordJPreparedTransaction';
      data: { jurisdictionName: string; attemptId: string; rawTransaction: string; feeAuthorization?: EvmFeeAuthorization };
    }
  | {
      type: 'replaceJPreparedTransaction';
      data: { jurisdictionName: string; attemptId: string; previousTransactionHash: string; rawTransaction: string; evidence: TronExpiryEvidence | EvmFeeEvidence };
    }
  | {
      /** Validator-local result for a previously durable retryJSubmit attempt. */
      type: 'recordJSubmitResult';
      data: {
        entityId: string;
        signerId: string;
        jurisdictionName: string;
        batchHash: string;
        entityNonce: number;
        batchGeneration: number;
        attemptId: string;
        attemptNumber: number;
        attemptedAt: number;
        outcome: 'submitted' | 'eventBarrier' | 'transientFailure' | 'terminalFailure' | 'reconciled';
        message?: string;
        adapterFailure?: JAdapterFailure;
        txHash?: string;
      };
    }
  | {
      /** Validator-local, WAL-replayable intent for one committed EntityRegistry action. */
      type: 'retryEntityRegistryAction';
      data: RetryEntityRegistryActionData;
    }
  | {
      /** Validator-local result for one exact durable EntityRegistry attempt. */
      type: 'recordEntityRegistryActionSubmitResult';
      data: RecordEntityRegistryActionSubmitResultData;
    }
  | {
      /** Internal result for one exact reserve-governance write retained in the committed J outbox. */
      type: 'recordGovernanceJSubmitResult';
      data: {
        entityId: string;
        signerId: string;
        jurisdictionName: string;
        proposalHash: string;
        payloadHash: string;
        attemptId: string;
        attemptNumber: number;
        attemptedAt: number;
        outcome: 'submitted' | 'transientFailure' | 'terminalFailure' | 'reconciled';
        message?: string;
        adapterFailure?: JAdapterFailure;
        txHash?: string;
      };
    }
  | {
      type: 'importJ';
      data: JurisdictionImportRequest;
    }
  | {
      /** Internal-only result of an already durable importJ intent. */
      type: 'completeImportJ';
      data: JurisdictionImportResult;
    };

/**
 * Transport envelope for REA-bound entity inputs.
 *
 * signerId is mandatory once an input enters runtime queues/outbox/network. The
 * older "entityId only, resolve later" shape can silently route to a stale
 * read-only replica or the wrong validator. Only `EntityAddressedOutput` may
 * omit it, and Runtime must resolve that output before it becomes an input.
 */
export interface RoutedEntityInput extends EntityInput {
  signerId: string;
  runtimeId?: string;
  /**
   * Authenticated Runtime-frame provenance. Outbound it survives durable
   * retries so frames are never combined; inbound it binds paired cross-j
   * Account inputs to the same source envelope. A committed Runtime input
   * retains it so WAL replay cannot pair legs from different source frames.
   */
  sourceRuntimeFrame?: {
    height: number;
    timestamp: number;
  };
  /**
   * Transport-only cohort for the exact two cross-j Account legs. It never
   * authorizes money: the receiving Runtime still state-validates both signed
   * Account frames before applying either one. The marker prevents unrelated
   * ACKs from being coupled or garbage-collected as an atomic pair.
   */
  atomicCrossJurisdictionPair?: {
    phase: 'proposal' | 'ack';
    pairKey: string;
  };
}

/** Fields signed by the source Runtime for one committed outbound R-frame. */
export interface UnsignedRuntimeEntityInputsEnvelope {
  sourceRuntimeId: string;
  sourceRuntimeHeight: number;
  sourceRuntimeTimestamp: number;
  entityInputs: DeliverableEntityInput[];
  atomicCrossJurisdictionPair?: {
    phase: 'proposal' | 'ack';
    pairKey: string;
  };
}

/**
 * Transport-independent source authentication for Runtime-to-Runtime input.
 *
 * Relay hop authentication only proves who spoke to the relay, so an envelope
 * that travels through a relay (sealed-box, unauthenticated sender) carries a
 * source signature bound to the exact target. A keyed direct session already
 * authenticates every frame to the handshake-signed peer identity, so the
 * per-envelope ECDSA signature is omitted there (it cost one sign plus one
 * recover per envelope on the hub main thread for no added authenticity).
 */
export interface RuntimeEntityInputsEnvelope extends UnsignedRuntimeEntityInputsEnvelope {
  sourceSignature?: string;
}

/**
 * Network-deliverable entity input.
 * By the time an input leaves the local runtime, target runtime resolution must
 * already be complete and runtimeId becomes mandatory.
 */
export interface DeliverableEntityInput extends RoutedEntityInput {
  runtimeId: string;
}

export type BrowserVMState = import('../jurisdiction/adapter/browservm/browservm-state').BrowserVmSerializedState;

/**
 * Deterministic data fixed by one committed Runtime frame.
 *
 * This object contains no mempool, transport, database handle, callback,
 * secret, wall clock, or retry machinery. A RuntimeFrame commits this State;
 * RuntimeReplica owns the machinery that builds and durably publishes it.
 */
interface RuntimeState {
  eReplicas: Map<string, EntityReplica>;  // Entity replicas (E-layer state machines)
  jReplicas: Map<string, JReplica>;       // Jurisdiction replicas (J-layer EVM state)
  height: number;
  timestamp: number;
}

/** One live Runtime instance: committed State plus local machine machinery. */
interface RuntimeInfrastructure {
  /** Derived Entity secrets keyed by canonical entityId; source seeds live in the Runtime WAL. */
  entityEncryptionPrivateKeys?: Map<string, string>;
  /** Canonical import seeds retained in authoritative snapshots after WAL compaction. */
  entityEncryptionSeeds?: Map<string, string>;
  /** Exact WAL-committed contexts installed only while replaying one Runtime frame. */
  replayEntityContexts?: Map<string, EntityInfraContext>;
  /** Failed attempts of this Runtime frame. `journaled` is what replay still has to repeat, empty while live. */
  failedEntityProposals?: { journaled: FailedEntityProposal[]; recorded: FailedEntityProposal[] };
  /**
   * Process-local chain clients, keyed by canonical jurisdiction name.
   *
   * Providers, signers, sockets, and callbacks are capabilities, not State.
   * Keeping them beside JReplica would make the object non-deterministic and
   * force every hash/snapshot path to remember an exclusion list.
   */
  liveJAdapters?: Map<string, import('../jurisdiction/adapter/types').JAdapter>;
  /**
   * Verified adapters produced during `importJ` materialization and held here
   * strictly until durable `completeImportJ` commit promotes them to `liveJAdapters`.
   * Process-local only: eliminates duplicate RPC contract/registry handshakes on boot.
   */
  preparedJAdapters?: Map<string, import('../jurisdiction/adapter/types').JAdapter>;
  /** What each Entity has proven between the pages of a reserve scan. Empty while the scan follows the tip. */
  reserveScanAncestors?: Map<string, import('../jurisdiction/adapter/receipt/ancestors').AncestorWalk>;
  /** Process-local transport overrides by jurisdiction identity; retained when adapters are recreated. */
  trustedJurisdictionRpcUrls?: ReadonlyMap<string, string>;
  /** Process-local native TRON host overrides paired with trustedJurisdictionRpcUrls. */
  trustedJurisdictionTronHosts?: ReadonlyMap<string, Readonly<{ tronFullHost: string; tronSolidityHost: string }>>;
  lifecyclePhase?: 'booting' | 'running' | 'quiescing' | 'stopped' | 'halted';
  /** Explicit operator-facing terminal status; never part of committed RuntimeState. */
  operatorStatus?: 'HALTED_REQUIRES_OPERATOR';
  loopActive?: boolean;
  halted?: boolean;
  fatalDebugPayload?: {
    message: string;
    stack?: string;
    height?: number;
    timestamp?: number;
  };
  loopPromise?: Promise<void> | null;
  stopLoop?: (() => void) | null;
  wakeLoop?: (() => void) | null;
  wakeRequested?: boolean;
  /** Local wallet scheduling only. Count admissions so a restored prefix is detectable. */
  offerBatchClock?: { admitted: number; firstEnqueuedAtMs: number };
  /** Process-local ingress fence owned by startup/catchup, never WAL State. */
  entityInputsReady?: boolean;
  /**
   * Networks that stay behind this fence while it is open for the others: their chain history is
   * not read yet, for example because the node is down. Only their own Entities wait.
   */
  silentJurisdictions?: ReadonlySet<string>;
  /** Boards the open fence could not wait for, with the chain height each must finalize first. */
  boardsBehindChain?: ReadonlyMap<string, number>;
  /** Ephemeral keys owned by the active storage writer; never persisted. */
  storageReplicaMetaKeys?: Set<string>;
  scheduledWakeIndex?: {
    heap: Array<{
      dueAt: number;
      entityId: string;
      signerId: string;
      generation: number;
    }>;
    /** Deadlines taken for a queued wake; publish returns them to the heap. */
    consumed: Array<{
      dueAt: number;
      entityId: string;
      signerId: string;
      generation: number;
    }>;
    generations: Map<string, number>;
    replicas: Map<string, EntityReplica>;
    /** The last answer about a Hub's task that had to read every waiting Account, per replica. */
    hubAnswers: Map<string, { askedAt: number; dueAt: number | null }>;
    initialized: boolean;
  };
  /** Account openings without an answer, per replica, as of its frame `frameHash`. Timing of this process, never State. */
  openingResends?: {
    lookedAt: number;
    tracks: Map<string, {
      frameHash: string | undefined;
      waits: Map<string, { frameHanko: string; attempts: number; dueAt: number | null }>;
    }>;
  };
  persistencePaused?: boolean;
  persistenceQuiescing?: boolean;
  /** Operator/HLT fence: a stopped external watcher must not be resurrected by the Runtime loop. */
  jurisdictionWatchersPaused?: boolean;
  /** Start of the most recent committed Runtime frame on the monotonic clock of this process. */
  lastFrameStartedAt?: number;
  maxEntityInputsPerFrame?: number;
  maxEntityTxsPerFrame?: number;
  processingPromise?: Promise<void> | null;
  /** Current process-local Runtime frame phase; diagnostics only, never committed or persisted. */
  runtimeFramePhase?: string | null;
  /** Diagnostics for the live frame writer. */
  queuedFrameWriters?: number;
  frameWriterTicket?: number;
  completedFrameWriters?: number;
  /** Admission in arrival order. Writers hold their turn until release, readers only until entry. */
  frameAccessTail?: Promise<void> | null;
  /** Infra-only read/write barrier; never part of deterministic Runtime State. */
  activeCommittedReaders?: number;
  committedReadersDrained?: Promise<void> | null;
  resolveCommittedReadersDrained?: (() => void) | null;
  /** True after owned-State mutation starts and until WAL-backed publish. */
  stateMutationInFlight?: boolean;
  /** Entity inputs detached from the live mempool and owned by the active runtime frame. */
  inFlightEntityInputs?: number;
  /** Wire bytes of inputs from peers in the mempool and in the current frame. */
  peerInputBytes?: number;
  /** The same bytes by the objects that the inputs carry. The end of each frame replaces the map with what waits. */
  queuedPeerInputSizes?: Map<object, number>;
  /** Wire bytes of the inputs in `fencedInboundEntityInputs`. */
  heldPeerInputBytes?: number;
  /**
   * Newest header-only authenticated J scan page per Entity replica key, waiting
   * for a Runtime frame with an Entity input for that replica. Never WAL State: after a crash
   * the watcher rescans from the replica's recorded contiguous height.
   */
  carriedJScanTips?: Map<string, Extract<RuntimeTx, { type: 'observeJRange' }>>;
  p2p?: RuntimeP2P | null | undefined;
  /** Process-local inbound direct sessions that can deliver to verified Entity routes. */
  observeDirectOnlineEntityIds?: (entityIds: readonly string[]) => ReadonlySet<string>;
  observeOnlineEntityIds?: (entityIds: readonly string[]) => ReadonlySet<string>;
  /** Whether this Runtime dialled our own server and is still connected. */
  hasOpenDirectSession?: (runtimeId: string) => boolean;
  pendingP2PConfig?: RuntimeP2PConfig | null;
  lastP2PConfig?: RuntimeP2PConfig | null;
  envChangeCallbacks?: Set<(state: RuntimeReplica) => void>;
  /** Terminal lifecycle notification, independent of an uncommitted financial frame. */
  runtimeHaltCallbacks?: Set<() => void>;
  runtimeFrameCommitCallbacks?: Set<(frame: { height: number; runtimeInput: RuntimeInput }) => void>;
  storageDb?: Level<Buffer, Buffer> | null | undefined;
  storageDbOpenPromise?: Promise<boolean> | null | undefined;
  /** Namespace opened once for this process; later frames must not re-check. */
  storageDbOpened?: boolean;
  /** WAL/current projection reconciliation is settled when the namespace opens, not per frame. */
  storageWalRecovered?: boolean;
  storageEpochRotatePromise?: Promise<void> | null;
  /** Last physically committed Book roots; identity enables O(dirty-path) storage diffs. */
  storagePersistedBooks?: Map<string, BookState>;
  /**
   * Compact field-hash manifests plus persistent Patricia map handles for the
   * last physically committed Accounts. Never pin full AccountReplica objects.
   */
  storagePersistedAccounts?: Map<string, PersistedAccountSnapshot>;
  /**
   * Compact field-hash manifests plus persistent collection handles for the
   * last materialized Entities. Excludes accounts, orderbookExt, and scalars.
   */
  storagePersistedEntities?: Map<string, PersistedEntitySnapshot>;
  /** Last materialized auxiliary path-tree fingerprint and WAL DB handle identity. */
  storageAuxiliaryRootsState?: Readonly<{ walDb: unknown; fingerprint: string }>;
  /** Content-addressed board nodes. Authority is the root in EntityState. */
  certifiedBoardNodes?: CertifiedBoardNodeStore;
  /** Newly created immutable nodes awaiting the same atomic batch as a root. */
  pendingCertifiedBoardNodes?: CertifiedBoardNodeStore;
  /** Validator-local receipt proofs; never sourced from Entity/peer state. */
  certifiedRegistrationEvidence?: Map<string, CertifiedRegistrationEvidence>;
  /** Dirty keys created by only the active Runtime frame. */
  currentStorageOverlayMarks?: Map<string, RuntimeOverlayRecord>;
  runtimeWalDb?: Level<Buffer, Buffer> | null | undefined;
  runtimeWalDbOpenPromise?: Promise<boolean> | null | undefined;
  /**
   * Read-only replay replicas may borrow the live Runtime's already-open WAL.
   * Their cleanup must release only this reference; the writer owns the Level
   * handle and is the only replica allowed to close it.
   */
  runtimeWalDbBorrowed?: boolean;
  infraDb?: Level<Buffer, Buffer> | null | undefined;
  infraDbOpenPromise?: Promise<boolean> | null | undefined;
  infraDbClosing?: boolean;
  infraDbPendingWrites?: Set<Promise<void>>;
  runtimeSyncChannel?: {
    postMessage(message: unknown): void;
    close(): void;
  } | null;
  /** Last post-WAL browser notification failure; never changes commit status. */
  runtimeSyncNotificationFailure?: {
    height: number;
    message: string;
  };
  logState?: {
    nextId: number;
    mirrorToConsole?: boolean;
    /** Warnings and errors since the last commit: how many are kept, their bytes, and how many were dropped. */
    diagnostics?: { kept: number; bytes: number; dropped: number };
  };
  /**
   * Uncommitted events produced by the single active Runtime frame. This is an
   * execution buffer, not a timeline. The authoritative RuntimeFrame never
   * contains activity logs; a rebuildable history projection may copy them
   * only after that frame is durably committed.
   */
  frameEvents?: FrameLogEntry[];
  /** Visible failure of the disposable activity projection; queries repair it from WAL. */
  runtimeActivityViewFailure?: {
    height: number;
    message: string;
  };
  /** Process-local aggregate of exact committed Entity events. */
  entityMetricStats?: Map<string, RuntimeEntityMetricStats>;
  /** Refusals of the last day by hour. In memory only: they start at zero with the process. */
  refusals?: { rows: Array<RuntimeRefusal & { hour: number }>; recent: Set<string> };
  /** Exact frame-local event set keyed by canonical bytes; preserves insertion order. */
  pendingAuditEvents?: Map<string, Record<string, unknown>>;
  /** Bounded FIFO retry queue for undelivered audit events; survives clearPendingAuditEvents. */
  auditRetryEvents?: Map<string, Record<string, unknown>>;
  /** Bounded, replayable wallet security status. Never stores untrusted payload bodies. */
  securityIncidents?: Map<string, RuntimeSecurityIncident>;
  recentReserveUpdatedEvents?: Map<string, {
    name: 'ReserveUpdated';
    args: Record<string, unknown>;
    blockNumber: number;
    blockHash: string;
    transactionHash: string;
    observedAt: number;
  }>;
  cleanLogs?: string[];
  verifiedProfileRoutes?: Map<string, {
    runtimeId: string;
    runtimeSignerId: string;
    runtimeEncPubKey: string;
    lastUpdated: number;
  }>;
  entityRuntimeHints?: Map<string, {
    runtimeId: string;
    seenAt: number;
  }>;
  externalWalletWatchOwners?: Map<string, Map<string, number>>;
  watcherDedupCounter?: import('../jurisdiction/adapter/watcher').EventBatchCounter;
  /** Last retained-outbox target set logged; the warning repeats only when it changes. */
  lastRetainedOutboxReport?: string;
  directEntityInputsDispatch?: ((
    targetRuntimeId: string,
    envelope: RuntimeEntityInputsEnvelope,
    ingressTimestamp?: number,
  ) => import('../protocol/payments/delivery-result').DeliveryResult) | null;
  /** Current authenticated recipient readiness; observation only, no dialing. */
  canDeliverEntityInputs?: (runtimeId: string) => boolean;
  /**
   * True only when the target runtime is already attached to this same
   * server/relay process with a cached encryption key. This is local socket
   * delivery capability, not permission to queue arbitrary public relay hops.
   */
  /**
   * Optional post-commit backup barrier. If present, runtime holds remote
   * side effects until this callback confirms external recovery storage for
   * the just-committed state.
   */
  recoveryBackupBarrier?: ((
    state: RuntimeReplica,
    info: {
      height: number;
      remoteOutputCount: number;
      jInputCount: number;
    },
  ) => Promise<void>) | null;
  /** Already committed J side effects awaiting a durable result RuntimeTx. */
  pendingCommittedJOutbox?: JInput[];
  /**
   * Inbound entity inputs admitted behind the j-catchup fence: their count is charged
   * against mempool capacity; released in arrival order when it opens for `inputs`.
   */
  fencedInboundEntityInputs?: {
    count: number;
    entries: Array<{
      count: number;
      inputs?: readonly RoutedEntityInput[];
      enqueue: (options: { localContinuation: true }) => void;
    }>;
  };
  /** Process-local: it derives its work from the committed routes and the two registries. */
  revealCarrier?: RevealCarrier;
  /** Process-local preparation tasks; recovery derives work from the committed outbox. */
  jPreparationTasks?: Map<string, Promise<void>>;
  /** Durable import intents awaiting a local, replayable completeImportJ result. */
  pendingJurisdictionImports?: Map<string, PendingJurisdictionImport>;
  /** Process-local materialization failures by importId; never durable. */
  jurisdictionImportFailures?: Map<string, JurisdictionImportFailure>;
  /** Caller-idempotent registration batches; completed records are O(actual batches). */
  numberedRegistrationIntents?: Map<string, NumberedRegistrationRecord>;
  /** Process-local serialized command lane; its lifetime is exactly this RuntimeReplica. */
  numberedRegistrationDriver?: {
    inFlight: Map<string, Promise<NumberedRegistrationCommandResult>>;
  };
  runtimeAdapterCommandFrontiers?: Map<
    string,
    import('./command/frontier').RuntimeAdapterCommandFrontier
  >;
}

export interface RuntimeReplica {
  state: RuntimeState;
  runtimeSeed?: string | undefined; // BrainVault seed backing this runtime (plaintext, dev mode)
  runtimeId?: string | undefined; // Runtime identity (usually signer1 address)
  /** Canonical Account authority is installed before the first Runtime frame. */
  accountAuthorityExecutionMode?: 'cutover' | undefined;
  /** Process-local Account executor; never part of Runtime state or WAL. */
  accountAuthorityEntityStageProvider?: import('../entity/consensus/account/execution-stage').AccountAuthorityEntityStageProvider | undefined;
  /** Active for one EntityInput and always cleared before returning to Runtime. */
  accountAuthorityEntityStage?: import('../entity/runtime-context').AccountAuthorityEntityStageCapability | undefined;
  /** Process-local diagnostics accumulator for non-double-counted entityStep timing; never State/WAL. */
  nestedPerfUs?: { value: number } | undefined;
  /**
   * Last durable Runtime graph materialization known by this live replica.
   * This is a storage cursor, not consensus state; recovery derives it from
   * the verified storage HEAD before replaying the WAL tail.
   */
  persistenceLastMaterializedHeight?: number | undefined;
  lastProcessEnteredAt?: number; // Wall-clock timestamp of most recent process() entry
  /** Ephemeral wall-clock boundary for the active process(); never consensus or WAL state. */
  activeProcessProgressAt?: number;
  /** Last completed operational phase of the active process(); diagnostics only. */
  activeProcessProgressStep?: string;
  dbNamespace?: string; // DB namespace for per-runtime persistence (defaults to runtimeId)
  // The sole live Runtime ingress queue. Persisted frames separately call
  // their immutable applied input `runtimeInput`.
  runtimeMempool: RuntimeInput;
  /** Process-local accumulated dirty storage keys; never consensus or WAL state. */
  overlay?: Map<string, RuntimeOverlayRecord>;
  runtimeConfig: {
    /** Minimum start-to-start period for live Runtime frames; replay/scenarios ignore it. */
    minFrameDelayMs: number;
    loopIntervalMs?: number;  // Loop interval for runtime processing
    /** Local operator warning only; never rejects an otherwise valid Entity frame. */
    entityConsensusStateWarningBytes?: number;
    advertiseProfileMirrors?: boolean; // Opt-in only; otherwise profiles do not correlate sibling entities.
    /**
     * Local operator alarms. These never reject or alter a deterministic
     * frame: exceeding a budget emits a structured warning after processing.
     */
    performance?: {
      maxCloneBytes?: number;
      maxCloneMs?: number;
      maxReducerMs?: number;
      maxWalMs?: number;
    };
    storage?: {
      enabled?: boolean;
      snapshotPeriodFrames?: number;
      retainSnapshots?: number;
      epochMaxBytes?: number;
      retainArchivedEpochs?: number;
      materializePeriodFrames?: number;
      canonicalHashPeriodFrames?: number;
      accountMerkleRadix?: 16 | 256;
    };
  };
  infrastructure?: RuntimeInfrastructure | undefined;
  gossip: GossipLayer;

  // The BrowserVM's durable image belongs to the replica. Its live provider is
  // owned exclusively by the process-local JAdapter.
  browserVMState?: BrowserVMState; // Serialized BrowserVM state for time travel

  // Active jurisdiction
  activeJurisdiction?: string | undefined; // Currently active J-replica name

  // Scenario mode: deterministic time control (scenarios set env.timestamp manually)
  scenarioMode?: boolean; // When true, runtime doesn't auto-update timestamp
  // Explicit dependency injection for scenario execution. Visual previews use the
  // real in-process EVM so they never depend on or flood an external RPC endpoint.
  scenarioJAdapterMode?: import('../jurisdiction/adapter/types').JAdapterMode;
  quietRuntimeLogs?: boolean; // When true, suppress noisy runtime console logs
  scenarioLogLevel?: 'debug' | 'info' | 'warn' | 'error'; // Scenario log verbosity
  strictScenario?: boolean; // When true, runtime asserts invariants per frame

  // Frame stepping: stop at specific frame for debugging
  stopAtFrame?: number | undefined; // When set, process() stops at this frame and dumps state

  // Snapshot extras for scenarios (set before process(), consumed by captureSnapshot)
  extra?: {
    subtitle?: {
      title: string;
      what?: string;
      why?: string;
      tradfiParallel?: string;
      keyMetrics?: string[];
    };
    description?: string;
  } | undefined;

  // Durable forensic outbox only. Recovery must fail loud on entries here;
  // automatic transport retries are deliberately absent until a later protocol.
  pendingNetworkOutputs?: RoutedEntityInput[];

  // Event emission methods (EVM-style - like Ethereum block logs)
  log: (message: string) => void;
  info: (category: LogCategory, message: string, data?: Record<string, unknown>, entityId?: string) => void;
  warn: (category: LogCategory, message: string, data?: Record<string, unknown>, entityId?: string) => void;
  error: (category: LogCategory, message: string, data?: Record<string, unknown>, entityId?: string) => void;
  emit: (eventName: string, data: Record<string, unknown>) => void; // Generic event emission
}

/**
 * Detached, explicitly-owned trace of one committed Runtime frame.
 *
 * It never belongs to RuntimeReplica. Production inspection reads WAL/LevelDB;
 * browser demos and tests own a collector with this value type.
 */
export interface EnvSnapshot {
  state: RuntimeState;
  runtimeSeed?: string;
  runtimeId?: string;
  dbNamespace?: string;
  browserVMState?: BrowserVMState;
  runtimeInput: RuntimeInput;
  runtimeOutputs: RoutedEntityInput[];
  description: string;
  gossip?: {
    profiles: Profile[];
  };
  meta?: {
    title?: string; // Short headline (e.g., "Bank Run Begins")
    subtitle?: {
      title: string;           // Technical summary (e.g., "Reserve-to-Reserve Transfer")
      what?: string;           // What's happening (optional)
      why?: string;            // Why it matters (optional)
      tradfiParallel?: string; // Traditional finance equivalent (optional)
      keyMetrics?: string[];   // Bullet points of key numbers
    };
  };
  // Interactive storytelling narrative
  narrative?: string; // Detailed explanation of what's happening in this frame
  // Cinematic view state for scenario playback
  viewState?: {
    camera?: 'orbital' | 'overview' | 'follow' | 'free';
    zoom?: number;
    focus?: string; // Entity ID to center on
    panel?: 'accounts' | 'transactions' | 'consensus' | 'network';
    speed?: number; // Playback speed multiplier
    position?: { x: number; y: number; z: number }; // Camera position
    rotation?: { x: number; y: number; z: number }; // Camera rotation
  };
  // Frame-specific structured logs
  logs?: FrameLogEntry[];
}
