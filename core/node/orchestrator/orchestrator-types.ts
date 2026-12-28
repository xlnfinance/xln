import type { ChildProcess } from 'node:child_process';
import type { ServerWebSocket } from 'bun';
import type { RelaySlot } from '../network/relay/admission';
import type { RuntimeFailureSignal } from '../../protocol/errors/failure-taxonomy';
import type { RuntimeSecurityIncidentTelemetry } from '../../protocol/errors/security-incident';
import type { RuntimeRefusal } from '../../runtime/types';
import type { ManagedChild, ManagedIdentity } from './bootstrap/custody-bootstrap';
import type { ChildFailureHistory } from './process/child-recovery-policy';
import type { StorageHealth } from '../../support/storage-monitor';
import type { IncidentJournalHealth } from '../network/relay/incident-journal';
import type { AttachedRecord } from './j-select/operator-pair';
import type { HubPairHealth } from './hub/node/hub-node-types';
import type { ChainFees } from '../watchtower/fee-balance';

export type Args = {
  host: string;
  port: number;
  relayUrl: string;
  relayAudienceUrls: string[];
  publicWsBaseUrl: string;
  nodeApiPortBase: number;
  nodePublicPortBase: number;
  rpcUrl: string;
  rpcUrls: Record<number, string>;
  dbRoot: string;
  mmEnabled: boolean;
  localGrowth?: boolean;
  resetAllowed: boolean;
  resetToken: string;
  deferInitialReset: boolean;
  custodyEnabled: boolean;
  custodyPort: number;
  custodyDaemonPort: number;
  custodyDbRoot: string;
  /** File that holds a dedicated Custody seed; the managed start names it. Null on stands that derive or override. */
  custodySeedFile: string | null;
  walletUrl: string;
  /** Hub whose own disputes are never auto-finalized; set only by the E2E dispute stand. */
  manualDisputeHub: string;
  /** Pinned operator record of two existing chains. Nothing in this mode may reset, mint or fund. */
  attached?: AttachedRecord;
};

export type OrchestratorSocketType = 'relay' | 'market';

export const resolveOrchestratorSocketType = (protocol: string | null): OrchestratorSocketType =>
  protocol === 'market' ? 'market' : 'relay';

export type OrchestratorWebSocket = ServerWebSocket<{
  type: OrchestratorSocketType;
  clientIp: string;
  audience: string;
  relaySlot: RelaySlot;
}>;

type StageTiming = {
  startedAt: number | null;
  completedAt: number | null;
  ms: number | null;
};

export type TimingMap = Record<string, StageTiming>;

type BootstrapTimelineStageStatus = 'done' | 'active' | 'blocked' | 'pending' | 'disabled';

type BootstrapTimelineStage = {
  key: string;
  label: string;
  status: BootstrapTimelineStageStatus;
  reason: string;
  failure: RuntimeFailureSignal | null;
  budgetMs: number | null;
  actualMs: number | null;
  startedAt: number | null;
  completedAt: number | null;
  evidence: Array<{
    label: string;
    value: string | number | boolean | null;
    unit?: string;
  }>;
};

type BootstrapTimelineBacklog = {
  processing: boolean;
  runtimeTxs: number;
  entityInputs: number;
  jInputs: number;
  queuedEntityInputCount: number;
  queuedEntityTxCount: number;
  total: number;
};

type BootstrapTimeline = {
  readyHash: string | null;
  runtimeStateHash: string | null;
  entityStateHash: string | null;
  readyAt: number | null;
  healthPoll: {
    actualMs: number | null;
    budgetMs: number;
  };
  backlog: BootstrapTimelineBacklog | null;
  lastEvent: {
    event: string;
    stage: string | null;
    at: string | null;
    height: number | null;
  } | null;
  stages: BootstrapTimelineStage[];
};

export type ResetState = {
  inProgress: boolean;
  lastError: string | null;
  startedAt: number | null;
  completedAt: number | null;
  failedAt: number | null;
};

type HubProcessSpec = {
  /** `H1`..`HN` — see HUB_NAMES. */
  name: string;
  region: string;
  seed: string;
  authSeed: string;
  signerLabel: string;
  apiPort: number;
  publicPort: number;
  dbPath: string;
  deployTokens: boolean;
  engine: 'rust' | 'typescript';
};

export type HubChild = HubProcessSpec & {
  proc: ChildProcess | null;
  startedAt: number | null;
  exitedAt: number | null;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  restartCount: number;
  recoveryInProgress: boolean;
  failureCounts: ChildFailureHistory;
  lastHealth: HubHealthPayload | null;
  lastInfo: HubInfoPayload | null;
  consecutiveHealthFailures?: number;
  recentStdout: string[];
  recentStderr: string[];
};

export type HubHealthPayload = {
  ok?: boolean;
  name?: string;
  height?: number;
  entityId?: string | null;
  runtimeId?: string | null;
  relayUrl?: string;
  apiUrl?: string;
  directWsUrl?: string;
  runtime?: {
    halted?: boolean;
    lifecyclePhase?: string;
    fatalDebugPayload?: unknown;
    securityIncidents?: RuntimeSecurityIncidentTelemetry[];
  };
  quiescence?: RuntimeQuiescenceHealth;
  /** Entities whose batch the chain does not confirm. */
  stuckChainWork?: string[];
  /** Chains whose head stands still for this Hub. */
  stalledChains?: number[];
  /** Absent for a Hub on the Rust engine, which does not count them. */
  refusals?: RuntimeRefusal[];
  p2p?: {
    directPeers?: Array<{ runtimeId: string; endpoint: string; open: boolean }>;
  };
  gossip?: {
    visibleHubNames?: string[];
    visibleHubIds?: string[];
    ready?: boolean;
  };
  mesh?: {
    ready?: boolean;
    pairs?: HubPairHealth[];
  };
  bootstrapProgress?: {
    active: boolean;
    startedAtMs: number;
    lastProgressAtMs: number;
    step: string;
    idleMs: number;
    totalMs: number;
    stallTimeoutMs: number;
  };
  bootstrapReserves?: {
    ok: boolean;
    targetMet?: boolean;
    tokens: Array<{
      tokenId: number;
      symbol: string;
      decimals: number;
      current: string;
      expectedMin: string;
      ready: boolean;
      operational?: boolean;
      targetMet?: boolean;
    }>;
    entities?: Array<{
      entityId: string;
      jurisdictionName?: string;
      primary?: boolean;
    isHub?: boolean;
      ready: boolean;
      targetMet: boolean;
      tokens: Array<{
        tokenId: number;
        symbol: string;
        decimals: number;
        current: string;
        expectedMin: string;
        ready: boolean;
        operational?: boolean;
        targetMet?: boolean;
      }>;
    }>;
  };
  marketMaker?: {
    enabled: boolean;
    ok: boolean;
    entityId: string | null;
    startupPhase: string | null;
    expectedOffersPerHub: number;
    expectedOffersPerPair?: number;
    hubs: Array<{
      hubEntityId: string;
      offers: number;
      ready: boolean;
      pairs?: Array<{
        pairId: string;
        offers: number;
        ready: boolean;
      }>;
    }>;
  };
  timings?: TimingMap;
};

export type HubInfoPayload = {
  name?: string;
  deliveryReady?: boolean;
  entityId?: string;
  hubEntities?: Array<{
    entityId?: string;
    signerId?: string;
    name?: string;
    jurisdictionName?: string;
    chainId?: number;
    depositoryAddress?: string;
    entityRegistryAddress?: string;
    primary?: boolean;
    isHub?: boolean;
    hubConfigured?: boolean;
  }>;
  runtimeId?: string;
  apiUrl?: string;
  relayUrl?: string;
  directWsUrl?: string;
  startupPhase?: string;
  runtimeBacklog?: unknown;
  bootstrap?: {
    readyHash?: string | null;
    runtimeStateHash?: string | null;
    entityStateHash?: string | null;
    restoredEntityStateHash?: string | null;
    readyAt?: number | null;
  };
};

type MarketMakerCrossRouteHealthPayload = {
  sourceJurisdiction: string;
  targetJurisdiction: string;
  sourceMmEntityId?: string;
  targetMmEntityId?: string;
  sourceHubEntityId: string;
  targetHubEntityId: string;
  offers: number;
  ready: boolean;
  depthReady?: boolean;
  blockers?: unknown[];
  pairs?: Array<{
    pairId: string;
    bookOwnerEntityId?: string;
    offers: number;
    ready: boolean;
    depthReady?: boolean;
    expectedOffers?: number;
    expectedBidOffers?: number;
    expectedAskOffers?: number;
    bidOffers?: number;
    askOffers?: number;
    snapshotDepthExact?: boolean;
    sourceTokenIds?: number[];
    targetTokenIds?: number[];
  }>;
};

export type MarketMakerCrossHealthPayload = {
  applicable: boolean;
  ok: boolean;
  expectedRoutes: number;
  expectedOffersPerRoute: number;
  expectedOffersPerPair: number;
  routeCount?: number;
  routes: MarketMakerCrossRouteHealthPayload[];
};

export type MarketMakerHealthPayload = {
  ok?: boolean;
  name?: string;
  height?: number;
  entityId?: string | null;
  runtimeId?: string | null;
  relayUrl?: string;
  apiUrl?: string;
  directWsUrl?: string;
  startupPhase?: string;
  runtime?: {
    halted?: boolean;
    lifecyclePhase?: string;
    fatalDebugPayload?: unknown;
    securityIncidents?: RuntimeSecurityIncidentTelemetry[];
  };
  p2p?: {
    directPeers?: Array<{ runtimeId: string; endpoint: string; open: boolean }>;
  };
  gossip?: {
    visibleHubNames?: string[];
    visibleHubIds?: string[];
    ready?: boolean;
  };
  marketMaker?: {
    enabled: boolean;
    ok: boolean;
    entityId: string | null;
    quiescence?: RuntimeQuiescenceHealth;
    expectedOffersPerHub: number;
    expectedOffersPerPair?: number;
    cross?: MarketMakerCrossHealthPayload;
    hubs: Array<{
      hubEntityId: string;
      offers: number;
      ready: boolean;
      depthReady?: boolean;
      blockers?: unknown[];
      pairs?: Array<{
        pairId: string;
        offers: number;
        ready: boolean;
        depthReady?: boolean;
        expectedOffers?: number;
      }>;
    }>;
  };
  bootstrap?: {
    readyHash?: string | null;
    runtimeStateHash?: string | null;
    entityStateHash?: string | null;
    restoredEntityStateHash?: string | null;
    readyAt?: number | null;
  };
};

export type MarketMakerInfoPayload = HubInfoPayload;

type ManagedRuntimeRole = 'hub' | 'market-maker';

type RuntimeQuiescenceHealth = {
  pendingRuntimeWork: number;
  pendingAccountFrames: number;
  accountMempoolTxs: number;
};

export type AggregatedHealth = {
  timestamp: number;
  source: {
    height: number | null;
    codeHash: string | null;
    gitHead: string | null;
    gitBranch: string | null;
    dirty: boolean;
    computedAt: number;
    owner: string;
    /** Chain ids the attached RPC endpoints answered with at this start. */
    attachedChainIds?: number[];
  };
  coreOk: boolean;
  systemOk: boolean;
  degraded: string[];
  failures: RuntimeFailureSignal[];
  reset: ResetState;
  system: {
    runtime: boolean;
    relay: boolean;
  };
  relay: {
    clientCount: number;
    managedRuntimeIds: string[];
    externalClientIds: string[];
    marketSubscriptions: {
      total: number;
      byIp: Record<string, number>;
      maxTotal: number;
      maxPerIp: number;
      maxCellsPerSubscription: number;
    };
  };
  process: {
    pid: number;
    ownerId: string;
    uptimeSec: number;
    rssBytes: number;
    heapUsedBytes: number;
    loadavg: number[];
    cpuCount: number;
    memory: {
      freeBytes: number;
      totalBytes: number;
      freePct: number;
    };
    children: Array<{
      role: ManagedRuntimeRole;
      name: string;
      pid: number | null;
      leasePid: number | null;
      leaseOwnerId: string | null;
      online: boolean;
      exitCode: number | null;
      exitSignal?: NodeJS.Signals | null;
      startedAt: number | null;
      exitedAt: number | null;
      restartCount: number;
      apiPort: number;
      dbPath: string;
      lastErrorLine: string | null;
      recentStdout: string[];
      recentStderr: string[];
    }>;
  };
  disk: {
    ok: boolean;
    minFreeBytes: number;
    shortfallBytes: number;
    freeBytes: number;
    usedBytes: number;
    totalBytes: number;
    shortfallGiB: number;
    freeGiB: number;
    usedGiB: number;
    totalGiB: number;
    usedPct: number;
  };
  storage: StorageHealth;
  incidentJournal: IncidentJournalHealth;
  hubMesh: {
    ok: boolean;
    hubIds: string[];
    pairs: Array<{ left: string; right: string; ok: boolean; expectedCreditAmount: string }>;
    direct: {
      openLinkCount: number;
      links: Array<{ fromRuntimeId: string; toRuntimeId: string; endpoint: string }>;
    };
  };
  marketMaker: {
    enabled: boolean;
    ok: boolean;
    failure: RuntimeFailureSignal | null;
    entityId: string | null;
    startupPhase: string | null;
    quiescence: RuntimeQuiescenceHealth | null;
    expectedOffersPerHub: number;
    expectedOffersPerPair?: number;
    cross: MarketMakerCrossHealthPayload;
    hubs: Array<{
      hubEntityId: string;
      offers: number;
      ready: boolean;
      depthReady?: boolean;
      blockers?: unknown[];
      pairs: Array<{
        pairId: string;
        bookOwnerEntityId?: string;
        offers: number;
        ready: boolean;
        depthReady?: boolean;
        expectedOffers?: number;
        expectedBidOffers?: number;
        expectedAskOffers?: number;
        bidOffers?: number;
        askOffers?: number;
        snapshotDepthExact?: boolean;
        sourceTokenIds?: number[];
        targetTokenIds?: number[];
      }>;
    }>;
  };
  bootstrapTimeline: BootstrapTimeline;
  custody: {
    enabled: boolean;
    ok: boolean;
    entityId: string | null;
    daemonPort: number | null;
    servicePort: number | null;
    /** Absent when the service of the exchange gave no answer: unknown is not zero. */
    waiting?: CustodyWaiting;
  };
  bootstrapReserves: {
    ok: boolean;
    targetMet: boolean;
    requiredTokenCount: number;
    entityCount: number;
    entities: Array<{
      entityId: string;
      role: 'hub' | 'market-maker';
      ready: boolean;
      targetMet: boolean;
      tokens: Array<{
        tokenId: number;
        symbol: string;
        decimals: number;
        current: string;
        expectedMin: string;
        ready: boolean;
        operational?: boolean;
        targetMet?: boolean;
      }>;
    }>;
  };
  hubs: Array<{
    entityId: string;
    name: string;
    online: boolean;
    runtimeId: string;
    selfRelayPresence: boolean;
    pid: number | null;
    apiPort: number;
    apiUrl: string;
    dbPath: string;
    startedAt: number | null;
    exitedAt: number | null;
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    recoveryInProgress: boolean;
    restartCount: number;
    lastErrorLine: string | null;
    quiescence: RuntimeQuiescenceHealth | null;
    bootstrapProgress: HubHealthPayload['bootstrapProgress'] | null;
    refusals: RuntimeRefusal[] | null;
  }>;
  /** Chains whose head stands still for at least one Hub. */
  stalledChains: number[];
  /** Null where this process does not run the watchtower. */
  tower: TowerState | null;
  timings: TimingMap;
};

export type TowerState = { ok: boolean; restartCount: number; fees: ChainFees[] };

export type MarketMakerChild = {
  name: 'MM';
  seed: string;
  authSeed: string;
  signerLabel: string;
  apiPort: number;
  publicPort: number;
  dbPath: string;
  proc: ChildProcess | null;
  startedAt: number | null;
  exitedAt: number | null;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  restartCount: number;
  failureCounts: ChildFailureHistory;
  lastHealth: MarketMakerHealthPayload | null;
  lastInfo: MarketMakerInfoPayload | null;
  lastStartupPhase: string | null;
  recentStdout: string[];
  recentStderr: string[];
};

/** Money at the exchange that waits for a decision of its operator. */
export type CustodyWaiting = {
  /** Receipts that no user of the exchange can be matched with. */
  unassignedReceipts: number;
  /** Final deposits of a known user that are not credited: paused, or below the minimum. */
  heldDeposits: number;
  /** Withdrawals whose payment has an unknown result. Their funds stay reserved. */
  withdrawalsInReview: number;
};

export type CustodySupportState = {
  daemonChild: ManagedChild;
  custodyChild: ManagedChild;
  identity: ManagedIdentity;
  hubIds: string[];
  custodyBaseUrl: string;
  daemonAuthSeed: string;
  daemonAuthAudience: string;
  daemonAuthKey: string;
};

export type ManagedRuntimeSpec = {
  role: ManagedRuntimeRole;
  name: string;
  script:
    | 'core/node/orchestrator/hub-node.ts'
    | 'core/node/orchestrator/mm-node.ts'
    | 'rscore/target/release/xlnrs';
  apiPort: number;
  dbPath: string;
};

export type ManagedRuntimeLease = ManagedRuntimeSpec & {
  ownerId: string;
  orchestratorPid: number;
  pid: number;
  cwd: string;
  startedAt: number;
  processStartedAt: number;
  updatedAt: number;
};
