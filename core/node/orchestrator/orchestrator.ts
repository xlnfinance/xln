#!/usr/bin/env bun
import { createCreditOfficerChild } from './credit-officer/child';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { safeStringify } from '../../protocol/serialization';
import { REMOTE_RUNTIME } from '../../config/constants';
import { readBooleanEnv, readPositiveIntegerEnv } from '../../config/environment';
import { errorMessage, isRecord } from '../../support/boundary-guards';
import { createStructuredLogger, registerStructuredLogSink } from '../../support/logger';
import { ensureErrorFeedRegistered } from '../../support/diagnostics/error-feed';
import {
  flushDiagnosticsJournalWithoutCleanMarker,
  handleOrchestratorDiagnosticsRequest,
  normalizeLoopbackHost,
  startDiagnosticsJournal,
  stopDiagnosticsJournalCleanly,
} from '../diagnostics/http-journal';
import { getClockStepUs } from '../../support/diagnostics/perf-ring';
import { dbRootPath } from '../../runtime/replica/platform';
import { createHubSpawner } from './process/spawn/hub';
import { createMarketMakerSpawner } from './process/spawn/market-maker';
import { createWatchtowerChild } from './process/spawn/watchtower';
import { startLocalGrowth } from './mesh/local-growth';
import { buildAttachedPlan } from './j-select/operator-pair';
import { planAttachedStack, requireAttachedSeeds, requireAttachedStateRoot } from './j-select/attached-stack';
import { deriveSignerAddressSync } from '../../account/crypto';
import { deriveAnvilDevPrivateKey } from './support/anvil-dev-accounts';
import { canonicalHubEngine } from './process/hub-engine-plan';
import { requestChildQuiesce } from '../api/server/stop/node-runtime-quiesce';
import { startCustodySupport } from './bootstrap/custody-bootstrap';
import { createCustodySupervisor } from './process/supervisor/custody-supervisor';
import { CUSTODY_SIGNER_LABEL } from '../../../custody/identity/pin';
import {
  clearDebugTimeline,
  createRelayStore,
  pushDebugEvent,
  type RelayStore,
} from '../network/relay/store';
import { normalizeRuntimeId } from '../network/p2p/auth/runtime-id';
import { openRelayIncidentJournal } from '../network/relay/incident-journal';
import { openClientReportJournal } from '../network/relay/client-reports';
import { createVariantFeedbackController } from '../api/server/feedback/variant';
import type { RelayRouterConfig } from '../network/relay/router';
import { closeRelayClientsForReset } from '../network/relay/reset';
import { canonicalizeRuntimeWsAudience } from '../network/p2p/ws-protocol';
import { createHelloChallengeRegistry } from '../network/p2p/auth/hello-challenge';
import { type MarketSnapshotPayload } from '../network/relay/market/snapshot';
import { createMarketSubscriptionStack } from '../network/relay/market/subscriptions';
import { createMarketCapController } from '../network/relay/market/cap/market-cap-controller';
import {
  fetchMarketPairCatalogFromHub,
  fetchMarketSnapshotsFromHub,
  fetchMarketTokensFromHub,
  listConnectedMarketHubEntityIds,
} from './hub/market-client';
import { handleMarketCapRequest } from './hub/market-cap-http';
import { selectManagedProfileAuthority, verifyManagedHubProfile, verifyDuringHubStartup } from './hub/node/profile-verifier';
import {
  assertMinDiskFree,
  buildDiskSummary,
  getStorageHealth,
  getStorageHealthSnapshotSync,
} from '../../support/storage-monitor';
import { pairingUnavailable } from '../api/server/ownership/local-pairing';
import { serveStaticApp } from '../api/server/static-assets';
import { enforceFaucetPolicy } from '../api/server/faucet/policy';
import { handleCustomContractsApi } from '../api/server/clause-lab';
import { handleWatchtowerProxy } from '../api/server/rpc/watchtower-proxy';
import { enforceApiBodyLimit, WATCHTOWER_PROXY_BODY_MAX_BYTES } from '../api/server/http-body-limit';
import { createAssistantProxyFromEnv, resolveAssistantDirectClientIp, resolveAssistantRateClientId } from '../api/server/assistant/proxy';
import { createHttpDrainTracker, stopServerGracefully } from './graceful-server';
import { publicAggregatedHealth, resolveSocketPeerAddress } from '../api/server/health/redaction';
import { dumpOpCounters, installGlobalOpCounters, resetOpCounters } from '../../support/performance/op-counters';
import {
  loadOrCreateOperatorToken,
  operatorPreflightResponse,
  ORCHESTRATOR_JSON_HEADERS,
  resolveOperatorAuthSource,
} from './hub/operator-access';
import {
  type AggregatedHealth,
  type HubChild,
  type HubHealthPayload,
  type ManagedRuntimeSpec,
  type MarketMakerChild,
  type MarketMakerHealthPayload,
  type OrchestratorWebSocket,
  type ResetState,
  type TimingMap,
} from './orchestrator-types';
import {
  CHILD_HEALTH_TIMEOUT_MS,
  HEALTH_RESPONSE_REFRESH_TIMEOUT_MS,
  HUB_COUNT,
  HUB_NAMES,
  RELAY_MARKET_MAX_SUBSCRIPTION_CELLS,
  RELAY_MARKET_MAX_SUBSCRIPTIONS,
  RELAY_MARKET_MAX_SUBSCRIPTIONS_PER_IP,
  STARTUP_TIMEOUT_MS,
  parseArgs,
} from './orchestrator-config';
import { fetchLoopback } from './server/loopback-fetch';
import { validateHubHealthPayload, validateHubInfoPayload } from './bootstrap/bootstrap-health-validation';
import { getConfiguredOfficialFoundationSignerId } from '../../jurisdiction/adapter/kernel/jurisdiction-loader';
import {
  createManagedRuntimeLeaseManager,
  readManagedProcessTable,
  type ManagedProcessTableEntry,
} from './process/managed-runtime-leases';
import {
  scheduleMarketMakerRecoverySpawn,
  startMarketMaker,
  type MarketMakerStartDeps,
} from './market-maker/node/mm-recovery-spawn';
import { buildPrometheusMetrics } from './prometheus';
import { deriveResetHealthOk } from './health/health-model';
import {
  buildAggregatedBootstrapReserveHealth,
  buildAggregatedCustodyHealth,
  readCustodyServiceHealth,
  type CustodyServiceHealth,
  buildAggregatedHubHealth,
  buildAggregatedHubMeshHealth,
  buildAggregatedRelayHealth,
  collectAggregatedHubMesh,
  collectBootstrapReserveEntities,
  collectManagedRelayClients,
  deriveAggregatedSystemStatus,
} from './health/aggregated-health-projections';
import {
  buildAggregatedMarketMakerHealth,
  countMarketSnapshotOrderDepth,
  type MarketSnapshotOrderDepth,
} from './market-maker/health/market-maker-aggregated-health';
import { buildPublicMarketMakerHealth } from './market-maker/health/market-maker-public-health';
import { buildPublicHubDiscoveryPayload, shareHubListing } from './hub/public-discovery';
import { handleResetHttpRequest } from './server/reset-http';
import {
  deploySecondaryJurisdictionStacks,
  provisionPrimaryRpcJurisdictionStack,
  readShardJurisdictions,
  resetLocalAnvilChains,
  resolvePrimaryHubJurisdiction,
  seedShardJurisdictions,
  syncCanonicalJurisdictionsFromShard,
  toPublicJurisdictionsPayload,
  type OrchestratorJurisdictionsConfig,
} from './j-select/jurisdictions';
import { rpcSlotOfPublicPath, rpcUrlEnv, rpcUrlFlag, secondaryRpcSlots } from '../network/rpc-slots';
import { createOrchestratorProxyHandlers, proxyNativeRest } from './proxy';
import { createHubApiRoutes } from './hub/hub-api-routes';
import { maybeHandleOrchestratorDebugApi } from './debug-api';
import { areHubChildrenReady } from './hub/hub-mesh-readiness';
import { HUB_MESH_CREDIT_AMOUNT } from './mesh/mesh-common';
import { normalizeMarketMakerHealthPayload } from './market-maker/health/market-maker-health-payload';
import { createMarketMakerChildPoller } from './market-maker/health/market-maker-child-poll';
import { createMarketMakerIdentityResolver } from './market-maker/identity-resolver';
import { createManagedRuntimeSecurityTelemetrySync } from './health/runtime-security-telemetry';
import {
  createCurrentBootstrapTimelineBuilder,
  createBootstrapTimelineTools,
} from './bootstrap/bootstrap-timeline';
import { createProcessHealthBuilder } from './health/process-health';
import { handleRuntimeImportHttpRequest } from './replica-import/runtime-import-http';
import { createRuntimeImportController } from './replica-import/runtime-import-controller';
import {
  decideChildFailure,
  type ChildFailureObservation,
} from './process/child-recovery-policy';
import { STORAGE_WRITER_LOCK_TTL_MS } from '../storage/runtime-dbs';
import { buildCrossLoadStartupSignerLabels, deriveManagedSignerInventory, deriveMeshChildSeed, readMeshSeedOverrides, requireMeshRootSeed, resolveMeshRuntimeSeed, withCustodySeedFile } from './mesh/mesh-seeds';
import {
  createResetCoordinator,
  resolveActiveResetOptions,
  type OrchestratorResetOptions,
} from './process/reset-coordinator';
import { completeResetStartup } from './process/reset-startup';
import {
  buildHealthFailures,
  createHealthRecomputer,
  resolveCurrentCapabilityHealth,
} from './health/orchestrator-health-support';
import {
  projectNativeH1ReserveHealth,
  readOrchestratorCodeFingerprint,
  resolveOrchestratorRelayUpgradeData,
  type NativeH1MeshPair,
  type NativeH1ReserveTarget,
} from './support/runtime-support';
import { nativeH1PeerRoutes } from './process/spawn/native-h1';
import { createNativeH1Bootstrap } from './bootstrap/native-h1-bootstrap';
import { createReadinessWaits } from './bootstrap/readiness-waits';
import { readChildFailureHistory } from './process/child-failure-diagnostics';
import { createChildFailureRecords } from './process/supervisor/child-failure-records';
import { reserveRelayUpgrade, sendRelayPayload } from '../network/relay/admission';
import { createOrchestratorAdmission } from './server/http-admission';
import { resolveRequestClientIp } from '../api/server/network/relay-direct';
import { createOrchestratorRelaySocketHandlers } from './server/relay-socket';

const cli = process.argv.slice(2);
const jurisdictionAction = cli.find(arg => /^--(?:preflight-jurisdictions|plan-attached)(?:=|$)/.test(arg));
if (jurisdictionAction) {
  try {
    const { runJurisdictionPreflight } = await import('./j-select/preflight');
    const report = jurisdictionAction.startsWith('--plan-attached')
      ? await planAttachedStack(cli, process.env)
      : await runJurisdictionPreflight(cli);
    console.log(safeStringify(report));
    process.exit(0);
  } catch (error) {
    // Upstream errors may contain RPC credentials or the complete request.
    const code = error instanceof Error && /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(error.message);
    console.error(code ? code[1] : 'JURISDICTION_PREFLIGHT_READ_FAILED');
    process.exit(1);
  }
}

const args = parseArgs();
const attached = args.attached ? buildAttachedPlan(args.attached, process.env) : null;
if (attached) {
  requireAttachedSeeds(process.env);
  requireAttachedStateRoot(args.dbRoot);
  // Jurisdiction lookups in this process read the pinned record from the environment, as its children do.
  Object.assign(process.env, attached.env);
} else {
  // This process deploys the contracts. The children that sign on the chain get their own key when they start.
  process.env['JADAPTER_DEV_PRIVATE_KEY'] = deriveAnvilDevPrivateKey(0);
}
let attachedChainIds: number[] = [];
await installGlobalOpCounters('orchestrator');
const orchestratorOwnerId = `${process.pid}:${Date.now()}:${randomUUID()}`;
const orchestratorCodeFingerprint = readOrchestratorCodeFingerprint();
const staleReapEnabled = process.env['XLN_SKIP_STALE_REAP'] !== '1';
const MARKET_MAKER_FULL_HEALTH_TIMEOUT_MS = Math.max(
  CHILD_HEALTH_TIMEOUT_MS,
  readPositiveIntegerEnv('XLN_MARKET_MAKER_FULL_HEALTH_TIMEOUT_MS', 60_000),
);
const MARKET_MAKER_RESTART_FENCING_GRACE_MS = STORAGE_WRITER_LOCK_TTL_MS + 1_000;
const relayUrl = args.relayUrl;
// There is one relay store/process. These are only its explicitly authenticated
// browser-facing proxy names; accepting a Host value never creates another relay.
const relayAudiences = new Set([
  canonicalizeRuntimeWsAudience(relayUrl),
  canonicalizeRuntimeWsAudience(new URL('/relay', args.publicWsBaseUrl).toString()),
  ...args.relayAudienceUrls.map(canonicalizeRuntimeWsAudience),
]);

const resolveRelayUpgradeData = (
  request: Request,
  url: URL,
  peerAddress: string | null,
): ReturnType<typeof resolveOrchestratorRelayUpgradeData> =>
  resolveOrchestratorRelayUpgradeData(request, url, peerAddress, relayAudiences);
const shardJurisdictionsPath = args.attached?.recordPath ?? join(args.dbRoot, 'jurisdictions.json');
const controlPlaneDir = join(args.dbRoot, '.control-plane');
const childDiagnosticsDir = join(controlPlaneDir, 'diagnostics');
const recentChildFailures = readChildFailureHistory(childDiagnosticsDir);
const debugIncidentJournalPath = String(
  process.env['XLN_DEBUG_INCIDENT_JOURNAL_PATH'] || `${args.dbRoot}.debug-incidents.jsonl`,
).trim();
const debugIncidentJournal = openRelayIncidentJournal(debugIncidentJournalPath);
const clientReportJournalPath = String(
  process.env['XLN_CLIENT_REPORTS_PATH'] || `${args.dbRoot}.client-reports.jsonl`,
).trim();
const clientReportJournal = openClientReportJournal(clientReportJournalPath);
const variantFeedbackPath = process.env['XLN_VARIANT_FEEDBACK_PATH']?.trim() || `${args.dbRoot}.variant-feedback.jsonl`;
const variantFeedbackController = createVariantFeedbackController({ path: variantFeedbackPath });
const managedRuntimeLeases = createManagedRuntimeLeaseManager({
  controlPlaneDir,
  ownerId: orchestratorOwnerId,
});
const jurisdictionsConfig: OrchestratorJurisdictionsConfig = {
  shardJurisdictionsPath,
  rpcUrls: args.rpcUrls,
  // Reset authority and network isolation are different capabilities. Dev is
  // resettable but must still expose configured public jurisdictions.
  ephemeralTestnet: process.env['XLN_EPHEMERAL_TESTNET'] === '1',
  ...(attached ? { attachExisting: attached.attachExisting } : {}),
};

const officialFoundationSignerId = getConfiguredOfficialFoundationSignerId();
const relayStore: RelayStore = createRelayStore('mesh-relay', {
  ...(officialFoundationSignerId ? { officialFoundationSignerId } : {}),
  incidentJournal: debugIncidentJournal,
  clientReportJournal,
});
const syncManagedRuntimeSecurityTelemetry = createManagedRuntimeSecurityTelemetrySync(relayStore);
ensureErrorFeedRegistered();
const childApiHost = normalizeLoopbackHost(args.host);
startDiagnosticsJournal(join(dbRootPath, 'diagnostics', 'orchestrator'), getClockStepUs());
registerStructuredLogSink((entry) => {
  if (entry.level !== 'error') return;
  pushDebugEvent(relayStore, {
    event: 'error',
    status: 'error',
    reason: entry.message,
    details: {
      source: 'orchestrator',
      severity: entry.level,
      ...entry,
    },
  });
});
const relayHelloChallenges = createHelloChallengeRegistry();
const routerConfig: RelayRouterConfig = {
  store: relayStore,
  send: sendRelayPayload,
  consumeHelloChallenge: (ws, challenge) => relayHelloChallenges.consume(ws, challenge),
  verifyProfile: profile => verifyDuringHubStartup(
    () => verifyManagedHubProfile(selectManagedProfileAuthority(hubChildren), normalizeLoopbackHost(args.host), profile),
    () => resetState.inProgress && !orchestratorShutdownStarted,
  ),
};

const timings: TimingMap = {
  reset_total: { startedAt: null, completedAt: null, ms: null },
  reset_stop_children: { startedAt: null, completedAt: null, ms: null },
  reset_clear_state: { startedAt: null, completedAt: null, ms: null },
  reset_spawn_h1: { startedAt: null, completedAt: null, ms: null },
  reset_wait_h1: { startedAt: null, completedAt: null, ms: null },
  reset_spawn_h23: { startedAt: null, completedAt: null, ms: null },
  reset_wait_hubs: { startedAt: null, completedAt: null, ms: null },
  reset_market_maker: { startedAt: null, completedAt: null, ms: null },
  reset_custody: { startedAt: null, completedAt: null, ms: null },
  reset_persist_ready_snapshots: { startedAt: null, completedAt: null, ms: null },
};

const resetState: ResetState = {
  inProgress: false,
  lastError: null,
  startedAt: null,
  completedAt: null,
  failedAt: null,
};
const configuredResetOptions: OrchestratorResetOptions = {
  enableMarketMaker: args.mmEnabled,
  enableCustody: args.custodyEnabled,
};
let activeResetOptions: OrchestratorResetOptions = {
  enableMarketMaker: false,
  enableCustody: false,
};
let pendingResetOptions: OrchestratorResetOptions | null = null;

const meshRootSeed = attached ? '' : requireMeshRootSeed();
const runtimeSeedOverrides = withCustodySeedFile(
  readMeshSeedOverrides(process.env['XLN_MESH_RUNTIME_SEEDS_JSON'], 'XLN_MESH_RUNTIME_SEEDS_JSON'),
  args.custodySeedFile,
  jurisdictionsConfig.ephemeralTestnet === true,
);
const radapterAuthSeeds = readMeshSeedOverrides(
  process.env['XLN_MESH_RADAPTER_AUTH_SEEDS_JSON'],
  'XLN_MESH_RADAPTER_AUTH_SEEDS_JSON',
);
const runtimeSeedFor = (name: string): string => resolveMeshRuntimeSeed(meshRootSeed, runtimeSeedOverrides, name);
const radapterAuthSeedFor = (name: string): string =>
  radapterAuthSeeds[name.toUpperCase()] || deriveMeshChildSeed(meshRootSeed, `radapter:${name}`);

const hubChildren: HubChild[] = HUB_NAMES.map((name, index) => {
  const engine = canonicalHubEngine(name);
  const apiPort = args.nodeApiPortBase + index;
  const configuredPublicPort = args.nodePublicPortBase + index;
  // TS owns /rpc and /ws on one Bun server. Rust H1 owns two
  // independent listeners, so its direct socket must use the first free slot
  // after the three hubs and MM when the configured bases coincide.
  const publicPort = engine === 'rust' && configuredPublicPort === apiPort
    ? args.nodePublicPortBase + HUB_COUNT + 1
    : configuredPublicPort;
  return {
    name,
    region: 'global',
    seed: runtimeSeedFor(name),
    authSeed: radapterAuthSeedFor(name),
    signerLabel: `${name.toLowerCase()}-hub`,
    apiPort,
    publicPort,
    dbPath: join(args.dbRoot, name.toLowerCase()),
    deployTokens: index === 0,
    engine,
    proc: null,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    restartTimer: null,
    restartCount: 0,
    recoveryInProgress: false,
    failureCounts: recentChildFailures,
    lastHealth: null,
    lastInfo: null,
    consecutiveHealthFailures: 0,
    recentStdout: [],
    recentStderr: [],
  };
});

let nativeH1ReserveTargets: readonly NativeH1ReserveTarget[] = [];
const nativeH1MeshPairs = new Map<string, NativeH1MeshPair>();

const projectNativeH1ReserveHealthForMesh = (health: HubHealthPayload): HubHealthPayload =>
  projectNativeH1ReserveHealth(
    health,
    hubChildren,
    relayStore,
    nativeH1ReserveTargets,
    nativeH1MeshPairs,
  );

const marketMakerChild: MarketMakerChild = {
  name: 'MM',
  seed: runtimeSeedFor('MM'),
  authSeed: radapterAuthSeedFor('MM'),
  signerLabel: 'mm-1',
  // MM sits immediately past the hub block. The literal 3 was "just past the
  // three hubs", which put MM on top of H4 the moment the mesh grew.
  apiPort: args.nodeApiPortBase + HUB_COUNT,
  publicPort: args.nodePublicPortBase + HUB_COUNT,
  dbPath: join(args.dbRoot, 'mm'),
  proc: null,
  startedAt: null,
  exitedAt: null,
  exitCode: null,
  exitSignal: null,
  restartTimer: null,
  restartCount: 0,
  failureCounts: recentChildFailures,
  lastHealth: null,
  lastInfo: null,
  lastStartupPhase: null,
  recentStdout: [],
  recentStderr: [],
};

// Every start of the exchange makes a new sign-in key, so an import link made before it no longer opens the daemon.
const custodySupervisor = createCustodySupervisor(() => {
  void publishRuntimeImportManifest().catch(error => {
    meshLog.warn('runtime_import_manifest.refresh_failed', { error: errorMessage(error) });
  });
});

const orchestratorOperatorTokenPath = process.env['XLN_ORCHESTRATOR_OPERATOR_TOKEN_PATH']?.trim()
  || join(args.dbRoot, 'operator-token');
const orchestratorOperatorToken = loadOrCreateOperatorToken(
  orchestratorOperatorTokenPath,
  process.env['XLN_ORCHESTRATOR_OPERATOR_TOKEN'],
);
const runtimeImportTokenTtlMs = Math.max(
  60_000,
  readPositiveIntegerEnv('XLN_RUNTIME_IMPORT_TOKEN_TTL_MS', REMOTE_RUNTIME.IMPORT_TOKEN_TTL_MS),
);
const runtimeImportRefreshMarginMs = Math.max(
  10_000,
  Math.min(
    runtimeImportTokenTtlMs - 1_000,
    readPositiveIntegerEnv('XLN_RUNTIME_IMPORT_REFRESH_MARGIN_MS', REMOTE_RUNTIME.IMPORT_TOKEN_REFRESH_MARGIN_MS),
  ),
);
const runtimeImportManifestPath = process.env['XLN_RUNTIME_IMPORT_MANIFEST_PATH']?.trim()
  || join(args.dbRoot, 'runtime-import-manifest.json');
const runtimeImportLogUrlEnabled = readBooleanEnv('XLN_RUNTIME_IMPORT_LOG_URL', false);
const creditOfficerChild = createCreditOfficerChild(args.dbRoot, args.port + 9);
const watchtowerChild = attached ? createWatchtowerChild({
  plan: attached, dbRoot: args.dbRoot, publicOrigin: new URL(args.walletUrl).origin, stopProcess: proc => stopProcess(proc),
}) : null;
let localGrowth: Awaited<ReturnType<typeof startLocalGrowth>> | undefined;
process.env['XLN_CREDIT_OFFICER_PORT'] = String(args.port + 9);

const custodyPublicRpcUrlEnv = String(process.env['XLN_CUSTODY_PUBLIC_RPC_URL'] || '').trim();

const CHILD_GRACEFUL_SHUTDOWN_MS = 20_000;
const CHILD_RESET_QUIESCE_TIMEOUT_MS = 45_000;
const CHILD_SHUTDOWN_QUIESCE_TIMEOUT_MS = Math.max(
  1_000,
  readPositiveIntegerEnv('XLN_CHILD_SHUTDOWN_QUIESCE_MS', 5_000),
);

type StopAllChildrenOptions = {
  quiesceRounds?: number;
  quiesceTimeoutMs?: number;
  quiescePauseMs?: number;
};

const startTiming = (stage: keyof typeof timings): number => {
  const now = Date.now();
  const timing = timings[stage];
  if (!timing) throw new Error(`Unknown timing stage: ${String(stage)}`);
  timing.startedAt = now;
  timing.completedAt = null;
  timing.ms = null;
  return now;
};

const finishTiming = (stage: keyof typeof timings, startedAt: number): void => {
  const completedAt = Date.now();
  const timing = timings[stage];
  if (!timing) throw new Error(`Unknown timing stage: ${String(stage)}`);
  timing.completedAt = completedAt;
  timing.ms = completedAt - startedAt;
  meshLog.info('timing', { stage, ms: timing.ms });
};

const meshLog = createStructuredLogger('mesh.orchestrator');
const assistantProxy = createAssistantProxyFromEnv(meshLog);

const toFiniteNumber = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

let lastBootstrapTailWarning = '';
const warnBootstrapTailRead = (message: string, path: string, error: unknown): void => {
  const detail = errorMessage(error);
  const key = `${message}:${path}:${detail}`;
  if (key === lastBootstrapTailWarning) return;
  lastBootstrapTailWarning = key;
  meshLog.warn(message, { path, error: detail });
};

const stopProcess = async (proc: ChildProcess | null): Promise<void> => {
  // Without a pid the process never started, so there is no exit to wait for.
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGTERM');
  const deadline = Date.now() + CHILD_GRACEFUL_SHUTDOWN_MS;
  while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
    await scheduler.wait(100);
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    meshLog.warn('child.stop_timeout_sigkill', {
      pid: proc.pid ?? null,
      timeoutMs: CHILD_GRACEFUL_SHUTDOWN_MS,
    });
    proc.kill('SIGKILL');
    const killDeadline = Date.now() + CHILD_GRACEFUL_SHUTDOWN_MS;
    while (proc.exitCode === null && proc.signalCode === null && Date.now() < killDeadline) {
      await scheduler.wait(100);
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      throw new Error(`CHILD_STOP_TIMEOUT pid=${proc.pid ?? 'unknown'}`);
    }
  }
};

const clearRelayState = (): void => {
  closeRelayClientsForReset(relayStore);
  relayStore.gossipProfiles.clear();
  marketCapController.clear();
  relayStore.activeHubEntityIds = [];
  clearDebugTimeline(relayStore);
  marketSubscriptionStack.clear();
};

const fetchFailureLog = new Map<string, { fingerprint: string; loggedAt: number }>();

const recordFetchFailure = (
  url: string,
  kind: 'http' | 'transport' | 'decode' | 'payload',
  detail: string,
  expectedPending = false,
): void => {
  const now = Date.now();
  const fingerprint = `${kind}:${detail}`;
  const previous = fetchFailureLog.get(url);
  if (previous?.fingerprint === fingerprint && now - previous.loggedAt < 5_000) return;
  fetchFailureLog.set(url, { fingerprint, loggedAt: now });
  if (expectedPending) {
    meshLog.info('health_fetch.pending', { url, kind, detail });
  } else {
    meshLog.warn('health_fetch.failed', { url, kind, detail });
  }
};

type FetchJsonOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; rateLimited: boolean };

const fetchJsonOutcome = async (
  url: string,
  timeoutMs = 2_000,
  expectedPending = false,
): Promise<FetchJsonOutcome> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchLoopback(url, { signal: controller.signal });
    if (!response.ok) {
      recordFetchFailure(url, 'http', `status=${response.status}`, expectedPending);
      return { ok: false, rateLimited: response.status === 429 };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      recordFetchFailure(url, 'decode', errorMessage(error), expectedPending);
      return { ok: false, rateLimited: false };
    }
    if (!isRecord(payload)) {
      recordFetchFailure(
        url,
        'payload',
        `type=${Array.isArray(payload) ? 'array' : typeof payload}`,
        expectedPending,
      );
      return { ok: false, rateLimited: false };
    }
    fetchFailureLog.delete(url);
    return { ok: true, payload };
  } catch (error) {
    recordFetchFailure(url, 'transport', errorMessage(error), expectedPending);
    return { ok: false, rateLimited: false };
  } finally {
    clearTimeout(timer);
  }
};

const fetchJson = async (
  url: string,
  timeoutMs = 2_000,
  expectedPending = false,
): Promise<Record<string, unknown> | null> => {
  const outcome = await fetchJsonOutcome(url, timeoutMs, expectedPending);
  return outcome.ok ? outcome.payload : null;
};

const getHubChildByEntityId = (hubEntityId: string): HubChild | null => {
  const normalized = String(hubEntityId || '').trim().toLowerCase();
  if (!normalized) return null;
  return hubChildren.find((child) => {
    const primaryEntityId = String(child.lastInfo?.entityId || child.lastHealth?.entityId || '').trim().toLowerCase();
    if (primaryEntityId === normalized) return true;
    return (child.lastInfo?.hubEntities || []).some((entry) =>
      String(entry?.entityId || '').trim().toLowerCase() === normalized
    );
  }) || null;
};

const getConnectedMarketHubEntityIds = (): string[] => listConnectedMarketHubEntityIds(hubChildren);

const getHealthyHubChild = (requiredEngine?: HubChild['engine']): HubChild | null =>
  hubChildren.find((candidate) =>
    (requiredEngine === undefined || candidate.engine === requiredEngine) &&
    candidate.proc?.exitCode === null &&
    candidate.proc?.signalCode === null &&
    candidate.lastHealth &&
    candidate.lastHealth.runtime?.halted !== true
  ) || null;

const getExitedHubChild = (): HubChild | null =>
  hubChildren.find((child) =>
    !child.recoveryInProgress &&
    (child.exitCode !== null || child.exitSignal !== null || child.proc?.exitCode !== null || child.proc?.signalCode !== null)
  ) || null;

const fetchHubMarketSnapshots = async (
  child: HubChild,
  hubEntityId: string,
  pairIds: string[],
  depth: number,
): Promise<MarketSnapshotPayload[]> => fetchMarketSnapshotsFromHub(
  { host: childApiHost, apiPort: child.apiPort, hubEntityId }, pairIds, depth,
);

const fetchHubMarketPairCatalog = async (hubEntityId: string) => {
  const child = getHubChildByEntityId(hubEntityId);
  if (!child) throw new Error(`MARKET_CAP_UNKNOWN_HUB:${hubEntityId}`);
  return fetchMarketPairCatalogFromHub({ host: childApiHost, apiPort: child.apiPort, hubEntityId });
};

const fetchHubMarketTokens = async (hubEntityId: string) => {
  const child = getHubChildByEntityId(hubEntityId);
  if (!child) throw new Error(`MARKET_CAP_UNKNOWN_HUB:${hubEntityId}`);
  return fetchMarketTokensFromHub({ host: childApiHost, apiPort: child.apiPort, hubEntityId });
};

const marketSubscriptionStack = createMarketSubscriptionStack<OrchestratorWebSocket>({
  maxSubscriptions: RELAY_MARKET_MAX_SUBSCRIPTIONS,
  maxSubscriptionsPerIp: RELAY_MARKET_MAX_SUBSCRIPTIONS_PER_IP,
  maxCellsPerSubscription: RELAY_MARKET_MAX_SUBSCRIPTION_CELLS,
  getClientIp: ws => String(ws?.data?.clientIp || 'unknown'),
  getConnectedHubEntityIds: getConnectedMarketHubEntityIds,
  fetchSnapshots: async (hubEntityId, pairIds, depth) => {
    const child = getHubChildByEntityId(hubEntityId);
    if (!child) {
      const error = new Error(`Unknown market hub: ${hubEntityId}`) as Error & { code?: string };
      error.code = 'E_UNKNOWN_HUB';
      throw error;
    }
    return fetchHubMarketSnapshots(child, hubEntityId, pairIds, depth);
  },
  onHandlerError: (error, msg) => {
    pushDebugEvent(relayStore, {
      event: 'error',
      reason: 'MARKET_HANDLER_EXCEPTION',
      details: { error: errorMessage(error), msgType: msg['type'] },
    });
  },
});

const marketCapController = createMarketCapController({
  relayStore,
  getConnectedHubEntityIds: getConnectedMarketHubEntityIds,
  fetchPairCatalog: fetchHubMarketPairCatalog,
  fetchTokenCatalog: fetchHubMarketTokens,
  fetchSnapshots: async (hubEntityId, pairIds, depth) => {
    const child = getHubChildByEntityId(hubEntityId);
    if (!child) throw new Error(`MARKET_CAP_UNKNOWN_HUB:${hubEntityId}`);
    return fetchHubMarketSnapshots(child, hubEntityId, pairIds, depth);
  },
});

const reportMarketCapFailure = (event: 'warn' | 'error', reason: string, message: string): void => void pushDebugEvent(relayStore, { event, reason, details: { message } });

const pollHubHealth = async (child: HubChild): Promise<void> => {
  const proc = child.proc;
  if (!proc || child.exitCode !== null || child.exitSignal !== null || proc.exitCode !== null || proc.signalCode !== null) return;
  const apiBase = `http://${normalizeLoopbackHost(args.host)}:${child.apiPort}`;
  const infoUrl = `${apiBase}/api/info`;
  const healthUrl = `${apiBase}/api/health`;
  const awaitingFirstHealth = child.lastInfo === null && child.lastHealth === null;
  const [rawInfo, healthOutcome] = await Promise.all([
    fetchJson(infoUrl, CHILD_HEALTH_TIMEOUT_MS, awaitingFirstHealth),
    fetchJsonOutcome(healthUrl, CHILD_HEALTH_TIMEOUT_MS, awaitingFirstHealth),
  ]);
  if (
    child.proc !== proc ||
    child.exitCode !== null ||
    child.exitSignal !== null ||
    proc.exitCode !== null ||
    proc.signalCode !== null
  ) return;
  if (rawInfo) {
    try {
      child.lastInfo = validateHubInfoPayload(rawInfo);
    } catch (error) {
      recordFetchFailure(infoUrl, 'payload', errorMessage(error));
    }
  }
  if (healthOutcome.ok) {
    try {
      const validatedHealth = validateHubHealthPayload(healthOutcome.payload);
      const nextHealth = child.engine === 'rust'
        ? projectNativeH1ReserveHealthForMesh(validatedHealth)
        : validatedHealth;
      syncManagedRuntimeSecurityTelemetry(child.name, nextHealth);
      child.lastHealth = nextHealth;
      child.consecutiveHealthFailures = 0;
      observeManagedRuntimeHalt(child, child.lastHealth);
    } catch (error) {
      child.consecutiveHealthFailures = (child.consecutiveHealthFailures ?? 0) + 1;
      recordFetchFailure(healthUrl, 'payload', errorMessage(error));
    }
  } else if (!healthOutcome.rateLimited) {
    // Never count a hub 429 HUB_BUSY response as an unhealthy/offline failure.
    child.consecutiveHealthFailures = (child.consecutiveHealthFailures ?? 0) + 1;
  }
  const entityIds = new Set<string>();
  const primaryEntityId = String(child.lastInfo?.entityId || child.lastHealth?.entityId || '').trim().toLowerCase();
  if (primaryEntityId) entityIds.add(primaryEntityId);
  for (const entry of child.lastInfo?.hubEntities || []) {
    const entityId = String(entry?.entityId || '').trim().toLowerCase();
    if (entityId) entityIds.add(entityId);
  }
  if (entityIds.size > 0) {
    relayStore.activeHubEntityIds = Array.from(new Set([
      ...relayStore.activeHubEntityIds,
      ...entityIds,
    ]));
  }
};

const HUB_HEALTH_CACHE_MS = 1_000;
let hubHealthPollInFlight: Promise<void> | null = null;
let hubHealthLastPolledAt = 0;
const pollAllHubHealth = async (): Promise<void> => {
  if (hubHealthPollInFlight) return hubHealthPollInFlight;
  if (Date.now() - hubHealthLastPolledAt < HUB_HEALTH_CACHE_MS) return;
  hubHealthPollInFlight = Promise.all(hubChildren.map(child => pollHubHealth(child)))
    .then(() => {
      hubHealthLastPolledAt = Date.now();
    })
    .finally(() => {
      hubHealthPollInFlight = null;
    });
  return hubHealthPollInFlight;
};

const readHubListing = shareHubListing(async includeOffline => {
  await pollAllHubHealth();
  return safeStringify(buildPublicHubDiscoveryPayload({
    hubChildren,
    relayStore,
    includeOffline,
    defaultJurisdiction: resolvePrimaryHubJurisdiction(jurisdictionsConfig),
  }));
});

const marketMakerPoller = createMarketMakerChildPoller({
  child: marketMakerChild,
  host: childApiHost,
  healthTimeoutMs: CHILD_HEALTH_TIMEOUT_MS,
  fullHealthTimeoutMs: MARKET_MAKER_FULL_HEALTH_TIMEOUT_MS,
  fetchJson: (url: string, timeoutMs?: number) =>
    fetchJson(url, timeoutMs, marketMakerChild.lastHealth === null),
});

const pollMarketMakerHealth = async (): Promise<void> => {
  try {
    await marketMakerPoller.pollHealth();
    if (marketMakerChild.lastHealth) {
      syncManagedRuntimeSecurityTelemetry(marketMakerChild.name, marketMakerChild.lastHealth);
      observeManagedRuntimeHalt(marketMakerChild, marketMakerChild.lastHealth);
    }
  } catch (error) {
    // As for a Hub, a wrong answer is recorded. Thrown from here it would fail a reset of the whole stack.
    recordFetchFailure(`http://${childApiHost}:${marketMakerChild.apiPort}/api/health`, 'payload', errorMessage(error));
  }
};
const fetchMarketMakerFullHealthForResponse = marketMakerPoller.fetchFullHealthForResponse;

let lastHealthResponseRefreshMs: number | null = null;
const refreshChildHealthForResponse = async (): Promise<void> => {
  const startedAt = Date.now();
  await Promise.race([
    Promise.allSettled([
      pollAllHubHealth(),
      pollMarketMakerHealth(),
      watchtowerChild?.poll(),
    ]).then(() => undefined),
    scheduler.wait(HEALTH_RESPONSE_REFRESH_TIMEOUT_MS).then(() => undefined),
  ]);
  lastHealthResponseRefreshMs = Date.now() - startedAt;
};

const {
  getMarketMakerIdentities,
  getMarketMakerProfiles,
  getHubIdentities,
  resolveLocalMarketMakerRpcUrl,
} = createMarketMakerIdentityResolver({
  args,
  marketMakerChild,
  hubChildren,
});

const { publishNativeHubProfile, driveH1Bootstrap } = createNativeH1Bootstrap({
  args,
  hubChildren,
  relayStore,
  resetState,
  nativeH1MeshPairs,
  setNativeH1ReserveTargets: targets => {
    nativeH1ReserveTargets = targets;
  },
  pollHubHealth,
  fetchJson,
  getMarketMakerIdentities,
  resolveLocalMarketMakerRpcUrl,
});

const clearChildRestartTimer = (child: { restartTimer: ReturnType<typeof setTimeout> | null }): void => {
  if (!child.restartTimer) return;
  clearTimeout(child.restartTimer);
  child.restartTimer = null;
};

const managedSpecForHub = (child: HubChild): ManagedRuntimeSpec => ({
  role: 'hub',
  name: child.name,
  script: child.engine === 'rust'
    ? 'rscore/target/release/xlnrs'
    : 'core/node/orchestrator/hub-node.ts',
  apiPort: child.apiPort,
  dbPath: child.dbPath,
});

const managedSpecForMarketMaker = (): ManagedRuntimeSpec => ({
  role: 'market-maker',
  name: marketMakerChild.name,
  script: 'core/node/orchestrator/mm-node.ts',
  apiPort: marketMakerChild.apiPort,
  dbPath: marketMakerChild.dbPath,
});

const reapStaleHubProcess = async (child: HubChild, processTable?: ManagedProcessTableEntry[]): Promise<void> => {
  if (!staleReapEnabled) return;
  await managedRuntimeLeases.reapStale(managedSpecForHub(child), child.proc?.pid ?? -1, processTable);
};

const reapStaleMarketMakerProcess = async (processTable?: ManagedProcessTableEntry[]): Promise<void> => {
  if (!staleReapEnabled) return;
  await managedRuntimeLeases.reapStale(managedSpecForMarketMaker(), marketMakerChild.proc?.pid ?? -1, processTable);
};

const reapStaleManagedChildren = async (): Promise<void> => {
  if (!staleReapEnabled) return;
  const processTable = await readManagedProcessTable();
  await Promise.all(hubChildren.map(child => reapStaleHubProcess(child, processTable)));
  if (args.mmEnabled) {
    await reapStaleMarketMakerProcess(processTable);
  }
};

let fatalOrchestratorShutdownStarted = false;
let orchestratorShutdownStarted = false;
const controlledStopPids = new Set<number>();

const rememberControlledStop = (proc: ChildProcess | null): void => {
  if (typeof proc?.pid === 'number') {
    controlledStopPids.add(proc.pid);
  }
};

const consumeControlledStop = (pid: number | null | undefined): boolean => (
  typeof pid === 'number' ? controlledStopPids.delete(pid) : false
);

const failFastUnexpectedChildExit = (message: string): void => {
  if (fatalOrchestratorShutdownStarted) return;
  fatalOrchestratorShutdownStarted = true;
  meshLog.error('child.unexpected_exit', { message });
  void (async () => {
    try {
      await stopAllChildren();
    } catch (error) {
      meshLog.error('child.unexpected_exit.stop_failed', { error: errorMessage(error) });
    } finally {
      process.exit(1);
    }
  })();
};

const managedChildFatalRoot = new Map<string, string>();
const persistedRuntimeHaltFingerprints = new Set<string>();
const {
  persistManagedChildFailure,
  pushManagedChildIncident,
  persistManagedChildFatalReport,
  captureManagedChildErrorLine,
  observeManagedRuntimeHalt,
  persistOrchestratorFailure,
} = createChildFailureRecords({
  relayStore,
  resetState,
  childDiagnosticsDir,
  orchestratorCodeFingerprint,
  marketMakerChild,
  managedChildFatalRoot,
  persistedRuntimeHaltFingerprints,
});

const handleUnexpectedHubFailure = (
  child: HubChild,
  observation: ChildFailureObservation,
): void => {
  if (fatalOrchestratorShutdownStarted) return;
  const decision = decideChildFailure(child.failureCounts, observation);
  child.failureCounts = decision.counts;
  let receiptPath: string;
  try {
    receiptPath = persistManagedChildFailure(child, observation, decision);
  } catch (error) {
    const diagnosticError = errorMessage(error);
    meshLog.error('child.failure_receipt_write_failed', {
      child: child.name,
      error: diagnosticError,
      originalFailure: observation.reason,
    });
    failFastUnexpectedChildExit(`${child.name} diagnostics persistence failed: ${diagnosticError}`);
    return;
  }
  meshLog.error('child.unexpected_exit', {
    child: child.name,
    code: observation.code,
    signal: observation.signal,
    reasonCode: decision.reasonCode,
    fingerprint: decision.fingerprint,
    identicalFailureCount: decision.count,
    action: decision.action,
    receiptPath,
  });
  pushManagedChildIncident(child, decision.reasonCode, observation.reason, {
    code: observation.code,
    signal: observation.signal,
    fingerprint: decision.fingerprint,
    identicalFailureCount: decision.count,
    action: decision.action,
    receiptPath,
  });
  if (decision.action === 'fail-stop') {
    failFastUnexpectedChildExit(
      `${child.name} repeated ${decision.reasonCode} ${decision.count} times; receipt=${receiptPath}`,
    );
    return;
  }

  child.recoveryInProgress = true;
  child.restartTimer = setTimeout(() => {
    child.restartTimer = null;
    void spawnHub(child).then(async () => {
      await waitForHubSelfReady(child);
      await publishNativeHubProfile(child);
      child.recoveryInProgress = false;
      meshLog.info('child.respawned_from_checkpoint', {
        child: child.name,
        fingerprint: decision.fingerprint,
        identicalFailureCount: decision.count,
        receiptPath,
      });
    }).catch(async (error) => {
      if (child.recoveryInProgress && child.restartTimer) return;
      const failedProc = child.proc;
      child.proc = null;
      rememberControlledStop(failedProc);
      await stopProcess(failedProc);
      child.recoveryInProgress = false;
      handleUnexpectedHubFailure(child, {
        role: 'hub',
        name: child.name,
        code: null,
        signal: null,
        reason: `HUB_RECOVERY_SPAWN_FAILED:${errorMessage(error)}`,
      });
    });
  }, decision.backoffMs);
};

/** What one start of the MM needs. A newer reset stops this MM and starts its own. */
const marketMakerStartDeps = (): MarketMakerStartDeps => {
  const resetStartedAt = resetState.startedAt;
  return {
    marketMakerChild,
    shouldAbortSpawn: () => fatalOrchestratorShutdownStarted || orchestratorShutdownStarted ||
      resetState.startedAt !== resetStartedAt,
    spawnMarketMaker,
    waitForMarketMakerSelfReady,
    rememberControlledStop,
    stopProcess,
    onSpawnFailed: reason => handleUnexpectedMarketMakerFailure({
      role: 'market-maker',
      name: marketMakerChild.name,
      code: null,
      signal: null,
      reason: `MM_START_FAILED:${reason}`,
    }),
  };
};

/** Keep the failure and start the MM again. No failure of it ends this process: the Hubs would stop with it. */
const handleUnexpectedMarketMakerFailure = (
  observation: ChildFailureObservation,
): void => {
  if (fatalOrchestratorShutdownStarted) return;
  const decision = decideChildFailure(marketMakerChild.failureCounts, observation);
  marketMakerChild.failureCounts = decision.counts;
  let receiptPath: string | null = null;
  try {
    receiptPath = persistManagedChildFailure(marketMakerChild, observation, decision);
    const details = {
      code: observation.code,
      signal: observation.signal,
      fingerprint: decision.fingerprint,
      identicalFailureCount: decision.count,
      action: decision.action,
      receiptPath,
    };
    meshLog.error('child.unexpected_exit', {
      child: marketMakerChild.name,
      reasonCode: decision.reasonCode,
      ...details,
    });
    pushManagedChildIncident(marketMakerChild, decision.reasonCode, observation.reason, details);
  } catch (error) {
    // The receipt, an error line and the incident all go to the disk. A warning goes to the console
    // alone, so it still reports the failure when the disk takes nothing.
    meshLog.warn('child.failure_receipt_write_failed', {
      child: marketMakerChild.name,
      error: errorMessage(error),
      originalFailure: observation.reason,
    });
  }

  scheduleMarketMakerRecoverySpawn({
    ...marketMakerStartDeps(),
    fencingGraceMs: MARKET_MAKER_RESTART_FENCING_GRACE_MS,
    backoffMs: decision.backoffMs,
    onSpawned: () => {
      meshLog.info('child.respawned_from_checkpoint', {
        child: marketMakerChild.name,
        fingerprint: decision.fingerprint,
        identicalFailureCount: decision.count,
        receiptPath,
      });
    },
  });
};

const buildSecondaryRpcArgs = (): string[] =>
  secondaryRpcSlots(args.rpcUrls).flatMap(slot => [rpcUrlFlag(slot), String(args.rpcUrls[slot])]);

const buildRpcChildEnv = (): Record<string, string> =>
  Object.fromEntries([1, ...secondaryRpcSlots(args.rpcUrls)].map(slot => [rpcUrlEnv(slot), String(args.rpcUrls[slot])]));

const resetSupervisedChildForSpawn = (child: HubChild | MarketMakerChild): void => {
  child.startedAt = Date.now();
  child.exitedAt = null;
  child.exitCode = null;
  child.exitSignal = null;
  child.restartCount += 1;
  child.lastHealth = null;
  child.lastInfo = null;
  if ('consecutiveHealthFailures' in child) child.consecutiveHealthFailures = 0;
  child.recentStdout = [];
  child.recentStderr = [];
  managedChildFatalRoot.delete(child.name);
};

const spawnHub = createHubSpawner({
  args,
  getNativePeerRoutes: () => nativeH1PeerRoutes(hubChildren, args.custodyEnabled ? runtimeSeedFor('CUSTODY') : undefined),
  getMarketMakerRuntimeId: () => deriveSignerAddressSync(marketMakerChild.seed, '1').toLowerCase(),
  relayUrl,
  shardJurisdictionsPath,
  attached: args.attached,
  orchestratorOwnerId,
  startupTimeoutMs: STARTUP_TIMEOUT_MS,
  getHubIdentities,
  getMarketMakerIdentities,
  buildSecondaryRpcArgs,
  buildRpcChildEnv,
  managedSpecForHub,
  reapStaleHubProcess,
  resetSupervisedChildForSpawn,
  managedRuntimeLeases,
  persistManagedChildFatalReport,
  captureManagedChildErrorLine,
  consumeControlledStop,
  isOrchestratorShutdownStarted: () => orchestratorShutdownStarted,
  handleUnexpectedHubFailure,
});
const spawnMarketMaker = createMarketMakerSpawner({
  args,
  relayUrl,
  shardJurisdictionsPath,
  attached: args.attached,
  orchestratorOwnerId,
  startupTimeoutMs: STARTUP_TIMEOUT_MS,
  marketMakerChild,
  buildSecondaryRpcArgs,
  buildRpcChildEnv,
  getHubIdentities,
  managedSpecForMarketMaker,
  reapStaleMarketMakerProcess,
  resetSupervisedChildForSpawn,
  managedRuntimeLeases,
  persistManagedChildFatalReport,
  captureManagedChildErrorLine,
  consumeControlledStop,
  isOrchestratorShutdownStarted: () => orchestratorShutdownStarted,
  handleUnexpectedMarketMakerFailure,
});

/** Resolves to the children that did not stop cleanly: their last frames still need the build that wrote them. */
const stopAllChildren = async (options: StopAllChildrenOptions = {}): Promise<string[]> => {
  await creditOfficerChild.stop();
  await watchtowerChild?.stop();
  await localGrowth?.stop();
  localGrowth = undefined;
  for (const child of hubChildren) {
    clearChildRestartTimer(child);
    child.recoveryInProgress = false;
  }
  clearChildRestartTimer(marketMakerChild);
  const ownedLiveChildren = hubChildren.filter((child) =>
    child.proc && child.proc.exitCode === null && child.proc.signalCode === null
  );
  const ownedLiveMarketMaker = marketMakerChild.proc &&
    marketMakerChild.proc.exitCode === null &&
    marketMakerChild.proc.signalCode === null
    ? marketMakerChild
    : null;
  // Its exit is wanted from here on. One during the quiesce rounds must not plan a new start.
  if (ownedLiveMarketMaker) rememberControlledStop(ownedLiveMarketMaker.proc);
  const quiesceRounds = options.quiesceRounds ?? 2;
  const quiesceTimeoutMs = options.quiesceTimeoutMs ?? CHILD_RESET_QUIESCE_TIMEOUT_MS;
  const quiescePauseMs = options.quiescePauseMs ?? 150;
  const quiesceUrls = [
    ...ownedLiveChildren.map((child) => `http://${normalizeLoopbackHost(args.host)}:${child.apiPort}/api/control/core/quiesce`),
    ...(ownedLiveMarketMaker ? [`http://${normalizeLoopbackHost(args.host)}:${ownedLiveMarketMaker.apiPort}/api/control/core/quiesce`] : []),
  ];
  // Initial reset often has no owned children yet. Do not probe random old listeners on the same ports.
  for (let round = 0; round < quiesceRounds && quiesceUrls.length > 0; round += 1) {
    await Promise.all(quiesceUrls.map((url) =>
      requestChildQuiesce(url, quiesceTimeoutMs, (event, details) => meshLog.warn(event, details))));
    await scheduler.wait(quiescePauseMs);
  }

  const hubProcs = hubChildren.map((child) => {
    const proc = child.proc;
    child.proc = null;
    return proc;
  });
  const mmProc = marketMakerChild.proc;
  marketMakerChild.proc = null;
  marketMakerChild.lastHealth = null;
  marketMakerChild.lastInfo = null;
  marketMakerChild.lastStartupPhase = null;

  for (const proc of hubProcs) rememberControlledStop(proc);

  await Promise.all([
    ...hubProcs.map((proc) => stopProcess(proc)),
    stopProcess(mmProc),
    custodySupervisor.stop(),
  ]);
  for (const child of hubChildren) managedRuntimeLeases.removeLease(managedSpecForHub(child));
  managedRuntimeLeases.removeLease(managedSpecForMarketMaker());
  return [...hubChildren.map((child, index) => [child.name, hubProcs[index]] as const), ['MM', mmProc] as const]
    .filter(([, proc]) => proc && proc.exitCode !== 0)
    .map(([name, proc]) => `${name}:${proc?.exitCode ?? proc?.signalCode}`);
};

const buildProcessHealth = createProcessHealthBuilder({
  hubChildren,
  marketMakerChild,
  ownerId: orchestratorOwnerId,
  managedSpecForHub,
  managedSpecForMarketMaker,
  readLease: (spec) => managedRuntimeLeases.readLease(spec),
});

const {
  buildBootstrapTimeline,
  readLastMarketMakerBootstrapEvent,
} = createBootstrapTimelineTools({
  getLastHealthResponseRefreshMs: () => lastHealthResponseRefreshMs,
  isRecord,
  marketMakerChild,
  resetState,
  timings,
  toFiniteNumber,
  warnTailRead: warnBootstrapTailRead,
});

const buildCurrentBootstrapTimeline = createCurrentBootstrapTimelineBuilder(
  buildBootstrapTimeline,
  HUB_NAMES.length,
);

/** What calls the operator while payments go on. */
const readOperatorState = () => {
  const stalledChains = [...new Set(hubChildren.flatMap(child => child.lastHealth?.stalledChains ?? []))];
  const tower = watchtowerChild?.state() ?? null;
  return {
    stalledChains,
    tower,
    chainWorkOk: hubChildren.every(child => !child.lastHealth?.stuckChainWork?.length),
    chainHeadOk: stalledChains.length === 0,
    towerOk: tower?.ok !== false,
  };
};

const readNewestHeight = (marketMakerHeight: number | undefined): number | null => {
  const heights = [
    ...hubChildren.map(child => Number(child.lastHealth?.height || 0)),
    Number(marketMakerHeight || 0),
  ].filter(height => Number.isFinite(height) && height > 0);
  return heights.length > 0 ? Math.max(...heights) : null;
};

const resolveCurrentCapabilityHealthForMesh = () => resolveCurrentCapabilityHealth(
  marketMakerChild,
  custodySupervisor.support(),
  activeResetOptions,
  pendingResetOptions,
  resetState.inProgress,
);

type AggregatedHealthInput = {
  marketMakerHealthOverride?: MarketMakerHealthPayload | null | undefined;
  /** What the exchange says about itself. Without it only its two processes are judged. */
  custodyService?: CustodyServiceHealth | undefined;
};

const computeAggregatedHealth = (options: AggregatedHealthInput = {}): AggregatedHealth => {
  const storage = getStorageHealthSnapshotSync();
  const marketMakerHealth = normalizeMarketMakerHealthPayload(options.marketMakerHealthOverride ?? marketMakerChild.lastHealth);
  const normalizedRelayClientIds = Array.from(relayStore.clients.keys())
    .map(normalizeRuntimeId)
    .filter(Boolean);
  const {
    managedRuntimeIds,
    relayClientIds,
    externalClientIds,
  } = collectManagedRelayClients(
    hubChildren,
    marketMakerChild,
    marketMakerHealth,
    normalizedRelayClientIds,
  );
  const hubs = buildAggregatedHubHealth(
    hubChildren,
    new Set(normalizedRelayClientIds),
    childApiHost,
  );
  const hubIds = hubs
    .map(hub => hub.entityId.toLowerCase())
    .filter(entityId => entityId.length > 0);
  const { pairs: pairSet, directLinks: directLinkMap } =
    collectAggregatedHubMesh(hubChildren, HUB_MESH_CREDIT_AMOUNT);
  const reserveEntities = collectBootstrapReserveEntities(hubChildren);
  const capabilityHealth = resolveCurrentCapabilityHealthForMesh();
  const marketMakerActive = capabilityHealth.marketMakerActive;
  const marketMakerBootstrapEvent = readLastMarketMakerBootstrapEvent();
  const eventStartupPhase = String(marketMakerBootstrapEvent?.stage || '').trim() || null;
  const mmStartupPhase = eventStartupPhase || marketMakerChild.lastStartupPhase;
  const mmEntityId = marketMakerActive
    ? String(marketMakerChild.lastInfo?.entityId || marketMakerHealth?.entityId || '').trim() || null
    : null;
  const aggregatedMarketMakerHealth = buildAggregatedMarketMakerHealth({
    mmEnabled: capabilityHealth.marketMakerEnabled,
    marketMakerActive,
    marketMakerHealth,
    hubEntityIds: hubIds,
    expectedHubCount: HUB_NAMES.length,
    entityId: mmEntityId,
    startupPhase: mmStartupPhase,
  });
  const mmOk = aggregatedMarketMakerHealth.ok;
  const hubsOnline = hubs.length === HUB_NAMES.length && hubs.every((hub) => hub.online);
  const hubMeshOk =
    hubsOnline &&
    hubIds.length === HUB_NAMES.length &&
    areHubChildrenReady(hubChildren);
  const custodyOk = capabilityHealth.custodyOk && options.custodyService?.ok !== false;
  const bootstrapReservesOk =
    reserveEntities.length >= HUB_NAMES.length &&
    reserveEntities.every((entity) => entity.ready);
  const bootstrapReserveTargetsMet =
    reserveEntities.length >= HUB_NAMES.length &&
    reserveEntities.every((entity) => entity.targetMet);
  const resetOk = deriveResetHealthOk(resetState);
  const { stalledChains, tower, ...operatorStatus } = readOperatorState();
  const { coreOk, systemOk, degraded } = deriveAggregatedSystemStatus({
    storageOk: storage.ok,
    hubsOnline,
    hubMeshOk,
    resetOk,
    marketMakerOk: mmOk,
    custodyOk,
    bootstrapReservesOk,
    bootstrapReserveTargetsMet,
    ...operatorStatus,
  });
  const failures = buildHealthFailures(degraded, aggregatedMarketMakerHealth);
  const bootstrapTimeline = buildCurrentBootstrapTimeline({
    storageOk: storage.ok,
    resetOk,
    hubs,
    hubsOnline,
    hubMeshOk,
    directOpenLinks: directLinkMap.size,
    capabilities: { ...capabilityHealth, custodyOk },
    marketMakerActive,
    marketMaker: aggregatedMarketMakerHealth,
    marketMakerStartupPhase: mmStartupPhase,
    bootstrapReservesOk,
    bootstrapReserveTargetsMet,
    reserveEntityCount: reserveEntities.length,
  });
  const relay = buildAggregatedRelayHealth(
    relayClientIds,
    managedRuntimeIds,
    externalClientIds,
    marketSubscriptionStack.snapshot(),
  );
  const hubMesh = buildAggregatedHubMeshHealth(
    hubMeshOk,
    hubIds,
    { pairs: pairSet, directLinks: directLinkMap },
  );
  const custody = buildAggregatedCustodyHealth(
    capabilityHealth.custodyEnabled,
    custodyOk,
    custodySupervisor.support()?.identity.entityId ?? null,
    args.custodyDaemonPort,
    args.custodyPort,
    options.custodyService?.waiting,
  );
  const bootstrapReserves = buildAggregatedBootstrapReserveHealth(
    bootstrapReservesOk,
    bootstrapReserveTargetsMet,
    Math.max(0, ...reserveEntities.map(entity => entity.tokens.length)),
    reserveEntities,
  );

  return {
    timestamp: Date.now(),
    source: {
      height: readNewestHeight(marketMakerHealth?.height),
      ...orchestratorCodeFingerprint,
      owner: 'orchestrator',
      ...(attached ? { attachedChainIds } : {}),
    },
    coreOk,
    systemOk,
    degraded,
    failures,
    reset: { ...resetState },
    system: {
      runtime: true,
      relay: true,
    },
    relay,
    process: buildProcessHealth(),
    disk: buildDiskSummary(storage),
    storage,
    incidentJournal: debugIncidentJournal.health,
    hubMesh,
    marketMaker: aggregatedMarketMakerHealth,
    bootstrapTimeline,
    custody,
    bootstrapReserves,
    hubs,
    stalledChains,
    tower,
    timings,
  };
};

const fetchRouteMarketSnapshots = async (
  hubEntityId: string,
  pairIds: string[],
): Promise<Map<string, MarketSnapshotOrderDepth>> => {
  const child = getHubChildByEntityId(hubEntityId);
  if (!child || pairIds.length === 0) return new Map();
  if (child.proc?.exitCode !== null || child.proc?.signalCode !== null || !child.lastHealth) return new Map();
  let snapshots: MarketSnapshotPayload[];
  try {
    snapshots = await fetchHubMarketSnapshots(child, hubEntityId, pairIds, 20);
  } catch (error) {
    meshLog.warn('market_snapshot.enrichment_unavailable', {
      hubEntityId,
      error: errorMessage(error),
    });
    return new Map();
  }
  return new Map(snapshots.map((snapshot) => [
    snapshot.pairId,
    countMarketSnapshotOrderDepth(snapshot),
  ]));
};

const recomputeHealthWithMarketMaker = createHealthRecomputer(details => {
  meshLog.warn('health.system_ok_blocked_by_cross_only', details);
});

const enrichMarketMakerFromHubSnapshots = async (health: AggregatedHealth): Promise<AggregatedHealth> => {
  const marketMaker = await buildPublicMarketMakerHealth(
    health.marketMaker,
    fetchRouteMarketSnapshots,
  );
  return recomputeHealthWithMarketMaker({ ...health, marketMaker }, marketMaker);
};

const buildAggregatedHealthResponse = async (
  options: {
    includeMarketSnapshots?: boolean;
    marketMakerHealthOverride?: MarketMakerHealthPayload | null | undefined;
  } = {},
): Promise<AggregatedHealth> => {
  // Two living processes do not make a working exchange: only the service knows whether it still reads its journal.
  const custody = custodySupervisor.support();
  const health = computeAggregatedHealth({
    marketMakerHealthOverride: options.marketMakerHealthOverride,
    custodyService: custody
      ? readCustodyServiceHealth(await fetchJson(`${custody.custodyBaseUrl}/api/health`, 1_500))
      : undefined,
  });
  return options.includeMarketSnapshots ? await enrichMarketMakerFromHubSnapshots(health) : health;
};

const {
  buildRuntimeImportManifest,
  clearRuntimeImportManifestFile,
  publishRuntimeImportManifest,
  resolveWalletRuntimeImportUrl,
} = createRuntimeImportController({
  publicWsBaseUrl: args.publicWsBaseUrl,
  walletUrl: args.walletUrl,
  custodyDaemonPort: args.custodyDaemonPort,
  custodyPublicRpcUrl: custodyPublicRpcUrlEnv,
  manifestPath: runtimeImportManifestPath,
  exposeUrl: runtimeImportLogUrlEnabled,
  tokenTtlMs: runtimeImportTokenTtlMs,
  refreshMarginMs: runtimeImportRefreshMarginMs,
  hubChildren,
  marketMakerChild,
  getActiveResetOptions: () => activeResetOptions,
  getCustodySupport: custodySupervisor.support,
  buildAggregatedHealthResponse,
  warnRefreshFailed: error => {
    meshLog.warn('runtime_import_manifest.refresh_failed', { error: errorMessage(error) });
  },
});

const {
  waitForMarketMakerSelfReady,
  waitForHubBaseline,
  waitForMarketMakerReady,
  waitForHubSelfReady,
  waitForShardJurisdictions,
} = createReadinessWaits({
  args,
  jurisdictionsConfig,
  hubChildren,
  marketMakerChild,
  pollHubHealth,
  pollAllHubHealth,
  pollMarketMakerHealth,
  computeAggregatedHealth,
  enrichMarketMakerFromHubSnapshots,
  getExitedHubChild,
});

/** Clear and redeploy the disposable chains, or keep every saved byte of a preserved testnet. */
const prepareTestnetState = async (preserveState: boolean): Promise<void> => {
  if (!preserveState && process.env['USE_ANVIL'] === 'true') {
    await resetLocalAnvilChains(jurisdictionsConfig);
    meshLog.info('local_anvil.reset_complete', {
      rpcUrls: Object.values(jurisdictionsConfig.rpcUrls).filter(Boolean).length,
    });
  }
  if (preserveState) {
    if (!existsSync(args.dbRoot)) {
      throw new Error(`PRESERVE_STATE_DB_ROOT_MISSING:${args.dbRoot}`);
    }
    if (!existsSync(shardJurisdictionsPath)) {
      throw new Error(`PRESERVE_STATE_JURISDICTIONS_MISSING:${shardJurisdictionsPath}`);
    }
  } else if (existsSync(args.dbRoot)) {
    rmSync(args.dbRoot, { recursive: true, force: true });
  }
  mkdirSync(args.dbRoot, { recursive: true });
  if (!preserveState) {
    seedShardJurisdictions(jurisdictionsConfig);
    const primaryProvision = await provisionPrimaryRpcJurisdictionStack(jurisdictionsConfig);
    meshLog.info('primary_jurisdiction.ready', {
      chainId: primaryProvision.chainId,
      deployed: primaryProvision.deployed,
      jurisdiction: primaryProvision.key,
    });
    await deploySecondaryJurisdictionStacks(jurisdictionsConfig);
    syncCanonicalJurisdictionsFromShard(jurisdictionsConfig);
  }
};

/** Read both pinned chains and nothing else: an attached start owns neither the contracts nor a way to clear state. */
const verifyAttachedChains = async (attachExisting: NonNullable<OrchestratorJurisdictionsConfig['attachExisting']>): Promise<void> => {
  const stacks = await Promise.all([
    provisionPrimaryRpcJurisdictionStack(jurisdictionsConfig),
    deploySecondaryJurisdictionStacks({ ...jurisdictionsConfig, attachExisting }),
  ]);
  attachedChainIds = stacks.map(stack => stack.chainId);
  meshLog.info('attached_chains.verified', { chainIds: attachedChainIds });
  watchtowerChild?.start();
};

const runReset = async (options: OrchestratorResetOptions = configuredResetOptions): Promise<void> => {
  if (attached && resetState.startedAt !== null) throw new Error('ATTACH_EXISTING_RESET_FORBIDDEN');
  if (options.enableMarketMaker && !configuredResetOptions.enableMarketMaker) {
    throw new Error('RESET_MARKET_MAKER_NOT_CONFIGURED');
  }
  if (args.localGrowth && !options.enableMarketMaker) throw new Error('LOCAL_GROWTH_REQUIRES_THREE_HUBS_AND_MM');
  if (options.enableCustody && !configuredResetOptions.enableCustody) {
    throw new Error('RESET_CUSTODY_NOT_CONFIGURED');
  }
  pendingResetOptions = options;
  resetState.inProgress = true;
  resetState.lastError = null;
  resetState.startedAt = Date.now();
  resetState.completedAt = null;
  resetState.failedAt = null;
  nativeH1ReserveTargets = [];
  nativeH1MeshPairs.clear();
  activeResetOptions = { enableMarketMaker: false, enableCustody: false };
  clearRuntimeImportManifestFile();
  const preserveState = process.env['XLN_MESH_PRESERVE_STATE_ON_RESET'] === '1';

  const resetTotalStartedAt = startTiming('reset_total');
  try {
    const stopStartedAt = startTiming('reset_stop_children');
    await stopAllChildren();
    finishTiming('reset_stop_children', stopStartedAt);

    const clearStartedAt = startTiming('reset_clear_state');
    clearRelayState();
    await reapStaleManagedChildren();
    if (jurisdictionsConfig.attachExisting) await verifyAttachedChains(jurisdictionsConfig.attachExisting);
    else await prepareTestnetState(preserveState);
    if (args.localGrowth) localGrowth = await startLocalGrowth(args.dbRoot, getHubIdentities(), getMarketMakerProfiles());
    finishTiming('reset_clear_state', clearStartedAt);

    const h1 = hubChildren[0]!;
    const h23 = hubChildren.slice(1);

    const spawnH1StartedAt = startTiming('reset_spawn_h1');
    const h1Spawned = spawnHub(h1).finally(() => finishTiming('reset_spawn_h1', spawnH1StartedAt));
    // Restored peers advertise immediately. Wait for the verifier's own API,
    // never for mesh readiness (which itself requires verified profiles).
    if (attached || (preserveState && h1.engine === 'typescript' && h23.length > 0)) {
      await h1Spawned;
      await waitForHubSelfReady(h1);
    }
    const spawnH23StartedAt = startTiming('reset_spawn_h23');
    await Promise.all([
      h1Spawned,
      Promise.all(h23.map(child => spawnHub(child)))
        .finally(() => finishTiming('reset_spawn_h23', spawnH23StartedAt)),
    ]);

    const waitH1StartedAt = startTiming('reset_wait_h1');
    await Promise.all(hubChildren.map(child => waitForHubSelfReady(child)));
    await publishNativeHubProfile(h1);
    finishTiming('reset_wait_h1', waitH1StartedAt);
    await waitForShardJurisdictions(h1);

    const waitForMesh = async (): Promise<void> => {
      const waitStartedAt = startTiming('reset_wait_hubs');
      try {
        await waitForHubBaseline();
      } finally {
        finishTiming('reset_wait_hubs', waitStartedAt);
      }
    };

    const shouldStartMarketMaker = args.mmEnabled && options.enableMarketMaker;
    const startConfiguredMarketMaker = async (): Promise<void> => {
      if (!shouldStartMarketMaker) return;
      const marketMakerStartedAt = startTiming('reset_market_maker');
      try {
        await startMarketMaker(marketMakerStartDeps());
        await waitForMarketMakerReady();
      } finally {
        finishTiming('reset_market_maker', marketMakerStartedAt);
      }
    };

    const startConfiguredCustody = async (): Promise<void> => {
      if (!args.custodyEnabled || !options.enableCustody) return;
      const custodyStartedAt = startTiming('reset_custody');
      const startExchange = async (signal: AbortSignal) => {
        const primaryJurisdiction = resolvePrimaryHubJurisdiction(jurisdictionsConfig);
        if (!primaryJurisdiction?.key) {
          throw new Error('CUSTODY_PRIMARY_JURISDICTION_MISSING');
        }
        return await startCustodySupport({
          apiBaseUrl: `http://${args.host}:${args.port}`,
          daemonPort: args.custodyDaemonPort,
          custodyPort: args.custodyPort,
          relayUrl,
          rpcUrl: args.rpcUrl,
          walletUrl: args.walletUrl,
          dbRoot: args.custodyDbRoot,
          seed: runtimeSeedFor('CUSTODY'),
          signerLabel: CUSTODY_SIGNER_LABEL,
          additionalStartupSigners: deriveManagedSignerInventory(runtimeSeedFor('CUSTODY'),
            process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE'] === '1' &&
            process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE'] === 'cross'
              ? buildCrossLoadStartupSignerLabels(readPositiveIntegerEnv('XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SWAPS', 1)) : []),
          profileName: 'Custody',
          jurisdictionId: primaryJurisdiction.key,
        }, signal);
      };
      await custodySupervisor.start(signal => startExchange(signal).catch(error => {
        if (!signal.aborted) meshLog.error('custody.bootstrap_failed', { error: errorMessage(error) });
        throw error;
      }));
      finishTiming('reset_custody', custodyStartedAt);
    };

    await completeResetStartup({ h1, host: childApiHost, shouldStartMarketMaker, preserveState, waitForMesh,
      driveH1Bootstrap: () => driveH1Bootstrap(h1, shouldStartMarketMaker),
      startMarketMaker: startConfiguredMarketMaker, startCustody: startConfiguredCustody });

    activeResetOptions = resolveActiveResetOptions(configuredResetOptions, options);
    finishTiming('reset_total', resetTotalStartedAt);
    resetState.completedAt = Date.now();
  } catch (error) {
    resetState.lastError = errorMessage(error);
    resetState.failedAt = Date.now();
    resetState.completedAt = null;
    throw error;
  } finally {
    resetState.inProgress = false;
    pendingResetOptions = null;
  }
  await publishRuntimeImportManifest();
  await creditOfficerChild.start(hubChildren);
};

const resetCoordinator = createResetCoordinator(runReset);

const ensureReset = (): Promise<void> =>
  resetCoordinator.ensure(configuredResetOptions);

const ensureResetWithOptions = (options: OrchestratorResetOptions): Promise<void> =>
  resetCoordinator.ensure(options);
const clientIp = (request: Request): string => resolveRequestClientIp(request, resolveSocketPeerAddress(server, request));
const {
  proxyAnyHubGet,
  proxyAnyHubRequest,
  proxyEntityHubApi,
  proxyHubApi,
  proxyRpc,
} = createOrchestratorProxyHandlers({
  clientIp,
  host: childApiHost,
  defaultRpcUrl: args.rpcUrl,
  pollAllHubHealth,
  getHubChildByEntityId,
  getHealthyHub: getHealthyHubChild,
});
const { handleHubApiRequest, handleHubAccountRequest } = createHubApiRoutes({
  host: childApiHost,
  getHubChildByEntityId,
  pollAllHubHealth,
  proxyHubApi,
});

const handleHealthRequest = async (
  url: URL,
  operatorAuthorized: boolean,
  headers: Record<string, string>,
): Promise<Response | null> => {
  const { pathname } = url;
  const fullHealth =
    pathname === '/api/health/full' ||
    (pathname === '/api/health' && url.searchParams.get('full') === '1');
  if (fullHealth) {
    await getStorageHealth();
    await refreshChildHealthForResponse();
    const marketMakerHealthOverride = activeResetOptions.enableMarketMaker
      ? await fetchMarketMakerFullHealthForResponse()
      : null;
    const health = await buildAggregatedHealthResponse({
      marketMakerHealthOverride,
      includeMarketSnapshots:
        url.searchParams.get('marketSnapshots') === '1',
    });
    return new Response(
      safeStringify(
        operatorAuthorized ? health : publicAggregatedHealth(health),
      ),
      { headers },
    );
  }
  if (pathname === '/api/health') {
    await getStorageHealth();
    await refreshChildHealthForResponse();
    const health = await buildAggregatedHealthResponse();
    return new Response(
      safeStringify(
        operatorAuthorized ? health : publicAggregatedHealth(health),
      ),
      { headers },
    );
  }
  if (pathname === '/api/metrics') {
    await getStorageHealth();
    await refreshChildHealthForResponse();
    const health = await buildAggregatedHealthResponse();
    return new Response(buildPrometheusMetrics(health, operatorAuthorized), {
      headers: {
        ...headers,
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      },
    });
  }
  return null;
};

const handleRuntimeImportRequest = (
  request: Request,
  url: URL,
  operatorAuthorized: boolean,
  headers: Record<string, string>,
): Promise<Response | null> =>
  handleRuntimeImportHttpRequest(request, url, operatorAuthorized, headers, {
    refreshChildHealthForResponse,
    buildAggregatedHealthResponse,
    buildRuntimeImportManifest,
    buildRuntimeImportUrl: resolveWalletRuntimeImportUrl,
  });

const handleResetRequest = (
  request: Request,
  pathname: string,
  operatorAuthorized: boolean,
  headers: Record<string, string>,
): Promise<Response | null> =>
  handleResetHttpRequest(request, pathname, operatorAuthorized, headers, {
    resetAllowed: args.resetAllowed,
    bindHost: args.host,
    resetToken: args.resetToken,
    mmEnabled: args.mmEnabled,
    custodyEnabled: args.custodyEnabled,
    ensureResetWithOptions,
    pollAllHubHealth,
    pollMarketMakerHealth,
    buildAggregatedHealthResponse,
    serializeError: errorMessage,
  });

const handleMetadataRequest = (
  url: URL,
  headers: Record<string, string>,
): Response | null => {
  if (url.pathname === '/api/info') {
    return new Response(
      safeStringify({
        name: 'mesh-control',
        relayUrl,
        rpcUrl: attached ? '/rpc' : args.rpcUrl,
        host: args.host,
        port: args.port,
        mmEnabled: args.mmEnabled,
        ...(localGrowth ? { localGrowth: localGrowth.info } : {}),
        resetAllowed: args.resetAllowed,
      }),
      { headers },
    );
  }
  if (url.pathname !== '/api/jurisdictions') return null;
  try {
    const payload = toPublicJurisdictionsPayload(
      jurisdictionsConfig,
      readShardJurisdictions(jurisdictionsConfig),
    );
    return new Response(payload, {
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    });
  } catch (error) {
    return new Response(safeStringify({ error: errorMessage(error) }), {
      status: 500,
      headers,
    });
  }
};

const httpDrain = createHttpDrainTracker();
const FRONTEND_STATIC_DIR = './frontend/build';

const handlePerformanceControl = (
  request: Request,
  pathname: string,
  operatorAuthorized: boolean,
  headers: HeadersInit,
): Response | null => {
  if (pathname !== '/api/control/performance/op-counters/reset' || request.method !== 'POST') return null;
  if (!operatorAuthorized) {
    return new Response(safeStringify({ error: 'Operator access required' }), { status: 403, headers });
  }
  resetOpCounters();
  return new Response(safeStringify({ ok: true }), { headers });
};

const handleChildApiRequest = async (
  operatorAuthorized: boolean,
  request: Request,
  url: URL,
  headers: Record<string, string>,
): Promise<Response | null> => {
  const creditResponse = await creditOfficerChild.proxy(request);
  if (creditResponse) return creditResponse;
  const hubApiResponse = await handleHubApiRequest(request, url);
  if (hubApiResponse) return hubApiResponse;
  return handleHubAccountRequest(request, url, headers, operatorAuthorized);
};

const tryOrchestratorDiagnostics = (
  request: Request,
  pathname: string,
  authSource: 'loopback' | 'bearer' | 'none',
): Promise<Response | null> => handleOrchestratorDiagnosticsRequest(
  request, pathname,
  { authorized: authSource !== 'none', source: authSource },
  childApiHost, [...hubChildren, { name: marketMakerChild.name, apiPort: marketMakerChild.apiPort, engine: 'ts' }],
);

const handlePublicSiteApi = async (
  request: Request,
  pathname: string,
  assistantClientId: string,
  peerAddress: string | null,
  operatorAuthorized: boolean,
  headers: Record<string, string>,
): Promise<Response | null> => {
  const assistantResponse = await assistantProxy.handle(request, pathname, assistantClientId);
  if (assistantResponse) return assistantResponse;
  return variantFeedbackController.handle(
    request, pathname, resolveRequestClientIp(request, peerAddress), operatorAuthorized, headers,
  );
};

const admitHttp = createOrchestratorAdmission();
const server = Bun.serve<OrchestratorWebSocket['data']>({
  hostname: args.host,
  port: args.port,
  idleTimeout: 120,
  maxRequestBodySize: WATCHTOWER_PROXY_BODY_MAX_BYTES,
  async fetch(request, serverRef) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const peer = resolveSocketPeerAddress(serverRef, request);
    if (request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket' && pathname === '/relay') {
      const slot = reserveRelayUpgrade(relayStore, request, peer);
      if (slot instanceof Response) return slot;
      let upgraded = false;
      try {
        const data = resolveRelayUpgradeData(request, url, peer);
        if (!data) return new Response('WebSocket audience not configured', { status: 400 });
        upgraded = serverRef.upgrade(request, { data: { ...data, relaySlot: slot } });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      } finally {
        if (!upgraded) slot.release();
      }
    }
    const authSource = resolveOperatorAuthSource(request, peer, orchestratorOperatorToken);
    const operatorAuthorized = authSource !== 'none';
    const slot = admitHttp(request, url, peer, operatorAuthorized);
    if (slot instanceof Response) return slot;
    const releaseHttp = httpDrain.begin();
    try {
    const bodyError = await enforceApiBodyLimit(request);
    if (bodyError) return bodyError;
    const headers = ORCHESTRATOR_JSON_HEADERS;
    const diagnostics = await tryOrchestratorDiagnostics(request, pathname, authSource);
    if (diagnostics) return diagnostics;
    const preflightResponse = operatorPreflightResponse(request, url, operatorAuthorized);
    if (preflightResponse) return preflightResponse;

    const pairingStatus = pairingUnavailable(request, pathname);
    if (pairingStatus) return pairingStatus;

    const performanceResponse = handlePerformanceControl(request, pathname, operatorAuthorized, headers);
    if (performanceResponse) return performanceResponse;
    const faucetPolicyResponse = await enforceFaucetPolicy(request, operatorAuthorized, process.env, headers);
    if (faucetPolicyResponse) return faucetPolicyResponse;

    const customContractsResponse = await handleCustomContractsApi(request, pathname, null);
    if (customContractsResponse) return customContractsResponse;

    const directClientIp = resolveAssistantDirectClientIp(serverRef, request);
    const assistantClientId = resolveAssistantRateClientId(request, directClientIp);
    const publicSiteResponse = await handlePublicSiteApi(
      request, pathname, assistantClientId, peer, operatorAuthorized, headers,
    );
    if (publicSiteResponse) return publicSiteResponse;

    if (pathname.startsWith('/api/tron/')) return await proxyNativeRest(request, headers, jurisdictionsConfig);
    const rpcProxyIndex = rpcSlotOfPublicPath(pathname);
    if (rpcProxyIndex !== null && request.method === 'POST') {
      return await proxyRpc(request, args.rpcUrls[rpcProxyIndex] || '', operatorAuthorized);
    }

    const childApiResponse = await handleChildApiRequest(operatorAuthorized, request, url, headers);
    if (childApiResponse) return childApiResponse;

    if (pathname === '/api/lending/state' && request.method === 'GET') {
      return await proxyAnyHubGet(request, `${pathname}${url.search}`);
    }

    if (
      (
        pathname === '/api/faucet/erc20' ||
        pathname === '/api/faucet/gas' ||
        pathname === '/api/faucet/reserve'
      )
      && request.method === 'POST'
    ) {
      return await proxyAnyHubRequest(request, pathname);
    }

    if (pathname === '/api/external-wallet/snapshot' && request.method === 'POST') {
      return await proxyEntityHubApi(request, '/api/external-wallet/snapshot');
    }

    const healthResponse = await handleHealthRequest(
      url,
      operatorAuthorized,
      headers,
    );
    if (healthResponse) return healthResponse;
    const runtimeImportResponse = await handleRuntimeImportRequest(
      request,
      url,
      operatorAuthorized,
      headers,
    );
    if (runtimeImportResponse) return runtimeImportResponse;

    if (pathname === '/api/hubs') {
      return new Response(await readHubListing(url.searchParams.get('includeOffline') === '1'), { headers });
    }

    if (pathname === '/api/market-cap' && request.method === 'GET') {
      return await handleMarketCapRequest({ url, headers, controller: marketCapController, report: reportMarketCapFailure });
    }

    const debugResponse = await maybeHandleOrchestratorDebugApi({
      request,
      pathname,
      url,
      headers,
      hubApiHost: childApiHost,
      relayStore,
      hubChildren,
      marketMakerChild,
      operatorAuthorized,
      pollAllHubHealth,
      pollMarketMakerHealth,
    });
    if (debugResponse) return debugResponse;

    const resetResponse = await handleResetRequest(
      request,
      pathname,
      operatorAuthorized,
      headers,
    );
    if (resetResponse) return resetResponse;
    const metadataResponse = handleMetadataRequest(url, headers);
    if (metadataResponse) return metadataResponse;

    if (pathname === '/api/tokens' && request.method === 'GET') {
      return await proxyAnyHubGet(request, `${pathname}${url.search}`);
    }

    if (pathname === '/api/watchtower-proxy' && (request.method === 'GET' || request.method === 'POST' || request.method === 'PUT')) {
      return await handleWatchtowerProxy(request, assistantClientId);
    }

    if (pathname.startsWith('/api/')) {
      return await proxyAnyHubRequest(request, `${pathname}${url.search}`);
    }

    const staticResponse = await serveStaticApp(request, pathname, FRONTEND_STATIC_DIR);
    if (staticResponse) return staticResponse;

    return new Response(safeStringify({
      error: `Unhandled mesh-control route: ${request.method} ${pathname}`,
    }), {
      status: 404,
      headers,
    });
    } finally {
      slot();
      releaseHttp();
    }
  },
  websocket: createOrchestratorRelaySocketHandlers({
    relayStore,
    relayHelloChallenges,
    marketSubscriptionStack,
    routerConfig,
  }),
});

const shutdown = async (): Promise<void> => {
  dumpOpCounters('orchestrator', 'shutdown');
  await stopServerGracefully(server, httpDrain, 'orchestrator', 5_000);
  const unclean = await stopAllChildren({
    quiesceRounds: 1,
    quiesceTimeoutMs: CHILD_SHUTDOWN_QUIESCE_TIMEOUT_MS,
  });
  if (unclean.length > 0) {
    meshLog.error('shutdown.unclean', { children: unclean });
    flushDiagnosticsJournalWithoutCleanMarker();
    process.exit(1);
  }
  stopDiagnosticsJournalCleanly();
  process.exit(0);
};

const requestShutdown = (signal: NodeJS.Signals): void => {
  if (orchestratorShutdownStarted) return;
  orchestratorShutdownStarted = true;
  if (resetState.inProgress) {
    meshLog.warn('reset.signal_during_reset', { signal });
  }
  void shutdown();
};
process.on('SIGTERM', () => { requestShutdown('SIGTERM'); });
process.on('SIGINT', () => { requestShutdown('SIGINT'); });
console.log(
  `CONTROL_READY host=${args.host} port=${args.port} relay=${relayUrl} rpc=${attached ? new URL(args.rpcUrl).origin : args.rpcUrl} mm=${args.mmEnabled ? 'on' : 'off'} custody=${args.custodyEnabled ? 'on' : 'off'} reset=${args.resetAllowed ? 'on' : 'off'} deferInitialReset=${args.deferInitialReset ? 'on' : 'off'}`,
);

assertMinDiskFree();

if (!args.deferInitialReset) {
  void ensureReset().catch(async (error) => {
    let receiptPath: string | null = null;
    try {
      receiptPath = persistOrchestratorFailure(error);
    } catch (receiptError) {
      meshLog.error('reset.failure_receipt_write_failed', {
        error: errorMessage(receiptError),
        originalFailure: errorMessage(error),
      });
    }
    meshLog.error('reset.initial_failed', { error: errorMessage(error), receiptPath });
    await stopAllChildren({
      quiesceRounds: 1,
      quiesceTimeoutMs: CHILD_SHUTDOWN_QUIESCE_TIMEOUT_MS,
    });
    process.exit(1);
  });
}
