import type { ethers } from 'ethers';
import type {
  Depository,
  EntityProvider,
} from '../../../../../jurisdictions/typechain-types/index';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityReplica } from '../../../../entity/types';
import type { JHistoryAnchorTxData } from '../../../../entity/tx/j-anchor/j-anchor-finality';
import type { EntityProvenValues } from '../state-anchor/rpc-proven-values-root';
import type {
  EventBatchCounter,
  PendingWatcherJBlockMap,
  PendingWatcherJHistoryRange,
} from '../../watcher';
import type { WatchedErc20Token } from '../../rpc-watcher-inputs';
import type { JAdapterMode } from '../../types';
import type { WatcherReceiptBatch } from './rpc-watcher-block-range';

type RpcWatcherScanProgress = {
  scannedThroughHeight: number;
  replicaScannedThrough: Record<string, number>;
};

export type HostedJAnchorDraft = Omit<JHistoryAnchorTxData, 'signature'>;

export type RpcWatcherPendingAnchor = {
  height: number;
  replicaKeys: string[];
  /** Verified drafts live only in the watcher session until admitted by the wallet. */
  hostedClaims?: ReadonlyMap<string, HostedJAnchorDraft>;
};

export type RpcWatcherTrace = {
  step: string;
  fromBlock: number | null;
  toBlock: number | null;
};

export type RpcWatcherServices = {
  inboxes?: ReturnType<typeof import('../../watcher/entity-inbox').createEntityInboxes>;
  provider: ethers.JsonRpcProvider;
  // Explicit protocol mode also covers private TVM chains; chainId remains
  // the verified jurisdiction/signature identity, never a finality allowlist.
  mode: JAdapterMode;
  chainId: number;
  rpcUrl?: string;
  readonly logSource?: string | undefined;
  watchPollMs?: number;
  pollWindowLimit?: number;
  headerBatchCalls?: number;
  receiptBatch?: WatcherReceiptBatch;
  depositoryAddress: string;
  entityProviderAddress: string;
  getDepository(): Depository;
  getEntityProvider(): EntityProvider;
  getLiveDepositoryAddress(): Promise<string>;
  getLiveEntityProviderAddress(): Promise<string>;
  assertStackBindingVerified(): void;
  readCurrentBlockNumber(): Promise<number>;
  readSafeBlockNumber(): Promise<number>;
  readBlockHeaders(heights: number[]): Promise<Array<{ jHeight: number; jBlockHash: string }>>;
  sendAuthenticatedBatch(
    calls: readonly { method: string; params: unknown[] }[],
  ): Promise<unknown[]>;
  resolveFinalityDepth(scenarioMode: boolean): number;
  isTransientRpcUnavailable(error: unknown): boolean;
};

export type RpcWatcherSession = {
  disputeReferences?: import('../../events/dispute/reference-state').DisputeReferenceState;
  env: RuntimeReplica;
  generation: number;
  interval: ReturnType<typeof setTimeout> | null;
  manualPolling: boolean;
  confirmationDepth: number;
  pollMs: number;
  lastSyncedBlock: number;
  scanProgress: RpcWatcherScanProgress;
  pendingBlocks: PendingWatcherJBlockMap;
  pendingHistoryRange: PendingWatcherJHistoryRange | null;
  pendingHistoryWaitKey: string;
  /** First anchor selected at this height; scanning waits for its Entity commit. */
  pendingAnchor: RpcWatcherPendingAnchor | null;
  pendingRewindReplicaKeys: string[];
  lastAuthorityAuditKey: string;
  /** Finalized board registries proven equal to EntityProvider storage: audit key -> storage registry root. */
  boardAnchorAudits: Map<string, string>;
  /** Finalized Entity reserves proven equal to Depository storage: audit key -> per-Entity reserve root, proven _tokens.length and entityNonces. */
  reserveAnchorAudits: Map<string, { root: string; tokenCount: bigint; batchNonce: bigint }>;
  /** Finalized Entity action nonces read from EntityProvider storage: audit key -> raw entityActionNonces. */
  actionNonceAudits: Map<string, bigint>;
  /** Finalized Entity open debts proven equal to Depository storage: audit key -> per-Entity storage debt root. */
  debtAnchorAudits: Map<string, string>;
  /** Open DebtEntry creations proven under their header, and creation hashes linked to a certified anchor. */
  debtProvenanceAudits: Set<string>;
  /** Process-local per-replica proven-values roots (fold == storage) of the last audit. Observation only. */
  provenValues: Map<string, EntityProvenValues>;
  lastObservedHead: number;
  lastCanonicalAuditAtMs: number;
  transientFailures: number;
  lastTransientLogAtMs: number;
  /** Process-local transport pressure shared by scheduled and explicit polls. */
  rpcCooldown: { backoffMs: number; untilMs: number; releaseWait: (() => void) | null };
  /** Shrinks under RPC or Runtime mempool pressure, grows after success. */
  maxBlocksPerPoll: number;
  txCounter: EventBatchCounter;
  readWatchedErc20Tokens(): Promise<WatchedErc20Token[]>;
};

export type RpcWatcherReadScope = {
  services: RpcWatcherServices;
  close(): void;
};

export type ActiveRpcWatcherSession = RpcWatcherSession & {
  abort: AbortController;
  reads: RpcWatcherReadScope;
};

export type RpcWatcherControllerState = {
  session: ActiveRpcWatcherSession | null;
  inFlight: Promise<void> | null;
  inFlightOwner: ActiveRpcWatcherSession | null;
  fatalError: string | null;
  generation: number;
  lastScanProgress: RpcWatcherScanProgress;
};

export type RpcWatcherMethods = {
  startWatching(env: RuntimeReplica): void;
  pollNow(): Promise<void>;
  getWatcherCurrentBlockNumber(): Promise<number>;
  isWatching(): boolean;
  stopWatching(): void;
  stopWatchingAndWait(): Promise<void>;
  getWatcherScanProgress(): RpcWatcherScanProgress;
  readPendingHostedJAnchor(replica: EntityReplica): HostedJAnchorDraft | null;
  revalidatePendingHostedJAnchor(replica: EntityReplica, claim: HostedJAnchorDraft): Promise<boolean>;
  /** Per-Entity proven-values roots (fold == storage) of the last canonical audit. Observation only. */
  getWatcherProvenValues(): EntityProvenValues[];
};
