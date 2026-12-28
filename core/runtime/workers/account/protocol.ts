import type {
  AccountInput,
  AccountReplica,
  AccountTx,
} from '../../../types/account';
import type {
  HandleAccountInputResult,
  ProposeAccountFrameResult,
} from '../../../account/consensus/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import type { PersistentRadixNodeCommitment } from '../../../protocol/state/persistent-radix-value-map';
import type { OpCounterSnapshot } from '../../../support/performance/op-counters';
import type { AccountAuthorityCommittedHanko } from '../../../entity/runtime-context';
import type { CertifiedBoardRecord } from '../../../types/entity-board-registry';
import type { BookIntent } from '../../../entity/books/book-intents';
import type { PaybookEntry } from '../../../entity/types';
import type { AccountEnvelopeUpdate } from '../../../account/envelope/entity-update';
import type { WorkerCreditorPolicySnapshot } from '../../../account/credit-policy';

export type TsAccountWorkerCertifiedBoard = Readonly<
  Pick<
    CertifiedBoardRecord,
    | 'entityId'
    | 'boardHash'
    | 'previousBoardHash'
    | 'previousBoardValidUntil'
    | 'previousBoardHash2'
    | 'previousBoardValidUntil2'
    | 'boardEpoch'
  >
>;

export type TsAccountWorkerOptions = Readonly<{
  ownerEntityId: string;
  workerCount: number;
  /** Complete 4096-entry logical-shard -> physical-worker assignment. */
  logicalShardToWorker?: readonly number[];
  accounts: ReadonlyMap<string, AccountReplica>;
  jReplicas?: ReadonlyMap<string, JReplica>;
  /** Deterministic board authority known at worker startup, keyed by Entity id. */
  settlementBoardAuthorities?: ReadonlyMap<string, string>;
}>;

export type TsApplyAccountInputsRequest = Readonly<{
  frameId: string;
  expectedAccountsRoot: string;
  entityTimestamp: number;
  finalizedJHeight: number;
  /** Mirrors the sequential Account transition's hub-role policy exactly. */
  owningEntityIsHub: boolean;
  chainId?: number | undefined;
  localBoardAuthority?: TsAccountWorkerCertifiedBoard;
  extraCertifiedBoards?: readonly TsAccountWorkerCertifiedBoard[];
  creditorPolicySnapshot?: WorkerCreditorPolicySnapshot;
  inputs: readonly Readonly<{
    accountId: string;
    input: AccountInput;
    /** Canonical Entity-created shell for an inbound Account genesis. */
    initialAccount?: Record<string, unknown>;
    counterpartyBoardAuthority?: TsAccountWorkerCertifiedBoard;
    refusalReason?: string;
  }>[];
}>;

export type TsProposeAccountFramesRequest = Readonly<{
  frameId: string;
  timestamp: number;
  jHeight: number;
  localBoardAuthority?: TsAccountWorkerCertifiedBoard;
  extraCertifiedBoards?: readonly TsAccountWorkerCertifiedBoard[];
  creditorPolicySnapshot?: WorkerCreditorPolicySnapshot;
  envelopeUpdates: readonly Readonly<{
    accountId: string;
    update: AccountEnvelopeUpdate;
    causalOrder?: number;
    /** Canonical local H=0 shell when this envelope update is the first outbound touch. */
    initialAccount?: Record<string, unknown>;
  }>[];
  txs: readonly Readonly<{
    accountId: string;
    txs: readonly AccountTx[];
    causalOrder?: number;
    /** Canonical local H=0 shell for an Account created in this EntityFrame. */
    initialAccount?: Record<string, unknown>;
    counterpartyBoardAuthority?: TsAccountWorkerCertifiedBoard;
  }>[];
  proposals: readonly Readonly<{
    accountId: string;
    selectedMempoolPositions?: readonly number[];
    counterpartyBoardAuthority?: TsAccountWorkerCertifiedBoard;
  }>[];
}>;

export type TsAccountWorkerEffect =
  | Readonly<{
      phase: 'inbound';
      order: number;
      accountId: string;
      result: HandleAccountInputResult;
    }>
  | Readonly<{
      phase: 'outbound-enqueue';
      order: number;
      accountId: string;
      result: HandleAccountInputResult;
    }>
  | Readonly<{
      phase: 'outbound-proposal';
      order: number;
      accountId: string;
      result: ProposeAccountFrameResult;
    }>;

export type TsAccountWorkerSubroot = Readonly<{
  shardId: number;
  node: PersistentRadixNodeCommitment | null;
}>;

/** Final touched Account values for one completed inbound→outbound Entity stage. */
export type TsAccountWorkerPostAccount = Readonly<{
  accountId: string;
  account: Record<string, unknown>;
  entityAccountLeaf: string;
}>;

export type TsAccountWorkerPhaseMetrics = Readonly<{
  workerIndex: number;
  operations: number;
  elapsedUs: number;
  heapUsedBytes: number;
  requestBytes: number;
  responseBytes: number;
  /** Coordinator-side IPC telemetry for this worker's round trip. */
  encodeMs: number;
  decodeMs: number;
  roundTripMs: number;
  /** Worker busy time; wait is queue/IPC idle inside the round trip. */
  workMs: number;
  waitMs: number;
  transitionMs: number;
  proposalMs: number;
  rootMs: number;
  materializeMs: number;
  workerEncodeMs: number;
  threadCpuUserMs: number;
  threadCpuSystemMs: number;
  /** Ordered transition rows executed in each touched logical shard. */
  shardRows: readonly (readonly [shardId: number, rows: number])[];
  operationsProfile: OpCounterSnapshot;
}>;

export type TsAccountWorkerBatchResult = Readonly<{
  /** Absent when this intermediate phase deliberately did not seal roots. */
  accountsRoot?: string;
  effects: readonly TsAccountWorkerEffect[];
  skippedProposals: readonly Readonly<{ order: number; accountId: string }>[];
  changedSubroots: readonly TsAccountWorkerSubroot[];
  /** Outbound only; inbound never copies Account documents back to the coordinator. */
  postAccounts?: readonly TsAccountWorkerPostAccount[];
  workers: readonly TsAccountWorkerPhaseMetrics[];
  ipc: Readonly<{
    requestBytes: number;
    responseBytes: number;
  }>;
  /** Coordinator-side phase cost split, measured — never extrapolated. */
  timings: Readonly<{
    /** Msgpack encode of outbound request payloads. */
    encodeMs: number;
    /** Msgpack decode of inbound worker responses. */
    decodeMs: number;
    /** Radix fold + ordinal restore + aggregate of worker results. */
    foldMs: number;
    /** Coordinator wall time to encode and post every worker request. */
    dispatchMs: number;
    /** Wall time from final post until all required workers responded. */
    joinMs: number;
  }>;
}>;

export type TsAccountWorkerInitialization = Readonly<{
  accounts: number;
  logicalShards: number;
  workers: number;
  accountsRoot: string;
  requestBytes: number;
  responseBytes: number;
}>;

export type TsAccountWorkerInitPayload = Readonly<{
  workerIndex: number;
  workerCount: number;
  ownedShardIds: readonly number[];
  ownerEntityId: string;
  accounts: readonly (readonly [accountId: string, account: Record<string, unknown>])[];
  jReplicas: readonly (readonly [string, JReplica])[];
  settlementBoardAuthorities: readonly (readonly [string, string])[];
}>;

export type TsAccountWorkerInboundPayload = Readonly<{
  phase: 'inbound';
  /** Seal dirty Account shard paths only when the caller consumes the root. */
  needShardRoot: boolean;
  frameId: string;
  restorePrevious: boolean;
  entityTimestamp: number;
  finalizedJHeight: number;
  owningEntityIsHub: boolean;
  chainId?: number | undefined;
  localBoardAuthority?: TsAccountWorkerCertifiedBoard;
  extraCertifiedBoards?: readonly TsAccountWorkerCertifiedBoard[];
  creditorPolicySnapshot?: WorkerCreditorPolicySnapshot;
  inputs: readonly Readonly<{
    order: number;
    accountId: string;
    input: AccountInput;
    initialAccount?: Record<string, unknown>;
    counterpartyBoardAuthority?: TsAccountWorkerCertifiedBoard;
    refusalReason?: string;
  }>[];
}>;

export type TsAccountWorkerOutboundPayload = Readonly<{
  phase: 'outbound';
  /** Final Account visit requests the one frame-boundary shard seal. */
  needShardRoot: boolean;
  /** This is the worker's first visit in the current Entity-frame attempt. */
  prepareAttempt: boolean;
  /** Snapshot post-Stage-2 state before speculative Wave 1 outbound execution. */
  captureOutboundBase?: boolean;
  /** Roll back speculative Wave 1 outbound state to the captured post-Stage-2 snapshot. */
  restoreOutboundBase?: boolean;
  frameId: string;
  timestamp: number;
  jHeight: number;
  localBoardAuthority?: TsAccountWorkerCertifiedBoard;
  extraCertifiedBoards?: readonly TsAccountWorkerCertifiedBoard[];
  creditorPolicySnapshot?: WorkerCreditorPolicySnapshot;
  envelopeUpdates: readonly Readonly<{
    accountId: string;
    update: AccountEnvelopeUpdate;
    causalOrder?: number;
    initialAccount?: Record<string, unknown>;
  }>[];
  txs: readonly Readonly<{
    order: number;
    accountId: string;
    txs: readonly AccountTx[];
    causalOrder?: number;
    initialAccount?: Record<string, unknown>;
    counterpartyBoardAuthority?: TsAccountWorkerCertifiedBoard;
  }>[];
  proposals: readonly Readonly<{
    order: number;
    accountId: string;
    selectedMempoolPositions?: readonly number[];
    counterpartyBoardAuthority?: TsAccountWorkerCertifiedBoard;
  }>[];
}>;

export type TsAccountWorkerPhasePayload =
  | TsAccountWorkerInboundPayload
  | TsAccountWorkerOutboundPayload;

type TsBookWorkerSlot = Readonly<{
  physicalSlot: number;
  intents: readonly BookIntent[];
}>;

export type TsBookWorkerPayload = Readonly<{
  slots: readonly TsBookWorkerSlot[];
}>;

export type TsBookWorkerResult = Readonly<{
  workerIndex: number;
  slots: readonly Readonly<{
    physicalSlot: number;
    deletes: readonly string[];
    puts: readonly (readonly [hashlock: string, entry: PaybookEntry])[];
    feesEarned?: bigint;
  }>[];
}>;

export type TsAccountWorkerCommittedHankoRow = Readonly<{
  accountId: string;
  hankos: readonly AccountAuthorityCommittedHanko[];
}>;

export type TsAccountWorkerInstallHankosPayload = Readonly<{
  entityHeight: number;
  expectedAccountsRoot?: string;
  rows: readonly TsAccountWorkerCommittedHankoRow[];
}>;

export type TsAccountWorkerInstallHankosResult = Readonly<{
  workerIndex: number;
  accounts: number;
  attached: number;
  accountsRoot: string;
}>;

export type TsAccountWorkerPhaseResult = Readonly<{
  workerIndex: number;
  effects: readonly TsAccountWorkerEffect[];
  skippedProposals: readonly Readonly<{ order: number; accountId: string }>[];
  subroots: readonly TsAccountWorkerSubroot[];
  postAccounts?: readonly TsAccountWorkerPostAccount[];
  operations: number;
  shardRows: readonly (readonly [shardId: number, rows: number])[];
  operationsProfile: OpCounterSnapshot;
  elapsedUs: number;
  heapUsedBytes: number;
  timings: Readonly<{
    transitionUs: number;
    proposalUs: number;
    rootUs: number;
    materializeUs: number;
  }>;
  threadCpuUserUs: number;
  threadCpuSystemUs: number;
}>;

export type TsAccountWorkerInitResult = Readonly<{
  workerIndex: number;
  accountCount: number;
  subroots: readonly TsAccountWorkerSubroot[];
  heapUsedBytes: number;
}>;

/** `residentId` names one owner replica's logical worker on a shared pool thread. */
export type TsAccountWorkerRequestEnvelope =
  | Readonly<{
      requestId: number;
      residentId: number;
      kind: 'init' | 'phase' | 'books' | 'install_hankos';
      payload: ArrayBuffer;
    }>
  | Readonly<{
      requestId: number;
      residentId: number;
      /** Drop the resident's state; no response. */
      kind: 'release';
    }>;

export type TsAccountWorkerFatalMeta = Readonly<{
  kind: 'storage' | 'disposition';
  disposition: import('../../../protocol/errors/failure-taxonomy').FailureDisposition;
  code: string;
}>;

export type TsAccountWorkerResponseEnvelope =
  | Readonly<{
      requestId: number;
      kind: 'result';
      payload: ArrayBuffer;
      encodeUs: number;
    }>
  | Readonly<{
      requestId: number;
      kind: 'fatal';
      error: string;
      stack?: string;
      failure?: TsAccountWorkerFatalMeta;
    }>;
