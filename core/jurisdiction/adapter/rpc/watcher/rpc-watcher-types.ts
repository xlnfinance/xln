import type { ethers } from 'ethers';
import type {
  Depository,
  EntityRegistry,
} from '../../../../../jurisdictions/typechain-types/index';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityProvenValues } from '../state-anchor/rpc-proven-values-root';
import type {
  EventBatchCounter,
  PendingWatcherJHistoryRange,
} from '../../watcher';
import type { WatchedErc20Token } from '../../rpc-watcher-inputs';
import type { JAdapterMode, JTokenInfo } from '../../types';

type RpcWatcherScanProgress = {
  scannedThroughHeight: number;
};

export type RpcWatcherTrace = {
  step: string;
  fromBlock: number | null;
  toBlock: number | null;
};

export type RpcWatcherServices = {
  inboxes?: ReturnType<typeof import('../../events/entity-inbox').createEntityInboxes>;
  provider: ethers.JsonRpcProvider;
  // Explicit protocol mode also covers private TVM chains; chainId remains
  // the verified jurisdiction/signature identity, never a finality allowlist.
  mode: JAdapterMode;
  chainId: number;
  rpcUrl?: string;
  watchPollMs?: number;
  depositoryAddress: string;
  entityRegistryAddress: string;
  getDepository(): Depository;
  getEntityRegistry(): EntityRegistry;
  getLiveDepositoryAddress(): Promise<string>;
  getLiveEntityRegistryAddress(): Promise<string>;
  assertStackBindingVerified(): void;
  readCurrentBlockNumber(): Promise<number>;
  readSafeBlockNumber(): Promise<number>;
  readTokenRegistry?: (refresh?: boolean) => Promise<JTokenInfo[]>;
  readBlockHeaders(heights: number[]): Promise<Array<{ jHeight: number; jBlockHash: string }>>;
  sendAuthenticatedBatch(
    calls: readonly { method: string; params: unknown[] }[],
  ): Promise<unknown[]>;
  logPageWidths: import('../../receipt/log-pages').LogPageWidths;
  resolveFinalityDepth(scenarioMode: boolean): number;
  isTransientRpcUnavailable(error: unknown): boolean;
};

export type RpcWatcherSession = {
  disputeReferences?: import('../../../../protocol/dispute/reference-state').DisputeReferenceState;
  env: RuntimeReplica;
  generation: number;
  interval: ReturnType<typeof setTimeout> | null;
  manualPolling: boolean;
  /** A wake that no poll has answered yet: only a poll that starts after it can see what it announced. */
  wakePending: boolean;
  /** Whether the last poll read further, for the watcher or for an Entity imported late. */
  advanced: boolean;
  /** How far every Entity here had read when the last poll ended. */
  localScan: number;
  confirmationDepth: number;
  pollMs: number;
  lastSyncedBlock: number;
  scanProgress: RpcWatcherScanProgress;
  pendingHistoryRange: PendingWatcherJHistoryRange | null;
  pendingHistoryWaitKey: string;
  /** A fresh-import 'j_anchor' enqueued at this height; scanning waits until every replica committed it. */
  pendingAnchor: { height: number; replicaKeys: string[] } | null;
  pendingRewindReplicaKeys: string[];
  lastAuthorityAuditKey: string;
  /** Finalized board registries proven equal to EntityRegistry storage: audit key -> storage registry root. */
  boardAnchorAudits: Map<string, string>;
  /** Finalized Entity reserves proven equal to Depository storage: audit key -> per-Entity reserve root, proven _tokens.length and entityNonces. */
  reserveAnchorAudits: Map<string, { root: string; tokenCount: bigint; batchNonce: bigint }>;
  /** Finalized Entity action nonces read from EntityRegistry storage: audit key -> raw entityActionNonces. */
  actionNonceAudits: Map<string, bigint>;
  /** Finalized Entity open debts proven equal to Depository storage: audit key -> per-Entity storage debt root. */
  debtAnchorAudits: Map<string, string>;
  /** Open DebtEntry creations proven under their header, and creation hashes linked to a certified anchor. */
  debtProvenanceAudits: Set<string>;
  /** Process-local per-replica proven-values roots (fold == storage) of the last audit. Observation only. */
  provenValues: Map<string, EntityProvenValues>;
  lastObservedHead: number;
  /**
   * The highest block that was read to its end, and when it last rose. An endpoint that repeats its head, or
   * announces blocks and refuses their logs, brings nothing.
   */
  readHead: { height: number; movedAtMs: number };
  lastCanonicalAuditAtMs: number;
  transientFailures: number;
  /** Polls in a row, up to the last fitting audit, whose answer belonged to another state or block. */
  unfitPolls: number;
  lastTransientLogAtMs: number;
  /** Process-local transport pressure shared by scheduled and explicit polls. */
  rpcCooldown: { backoffMs: number; untilMs: number; releaseWait: (() => void) | null };
  /** Shrinks under RPC or Runtime mempool pressure and to the size of a step that was cut, grows after success. */
  maxBlocksPerPoll: number;
  txCounter: EventBatchCounter;
  readWatchedErc20Tokens(): Promise<WatchedErc20Token[]>;
};

export type RpcWatcherControllerState = {
  session: RpcWatcherSession | null;
  inFlight: Promise<void> | null;
  fatalError: { message: string; finalizedHistoryConflictHeight?: number; lastSyncedBlock?: number } | null;
  generation: number;
  lastScanProgress: RpcWatcherScanProgress;
  halted: { promise: Promise<void>; resolve: () => void };
};

export type RpcWatcherMethods = {
  startWatching(env: RuntimeReplica): void;
  pollNow(): Promise<void>;
  wakeWatcher(): void;
  isWatching(): boolean;
  stopWatching(): void;
  stopWatchingAndWait(): Promise<void>;
  getWatcherScanProgress(): RpcWatcherScanProgress;
  getHeadMovedAtMs(): number | null;
  getFinalizedHistoryConflictHeight(): number | null;
  watcherHalted(): Promise<void>;
  /** Per-Entity proven-values roots (fold == storage) of the last canonical audit. Observation only. */
  getWatcherProvenValues(): EntityProvenValues[];
};
