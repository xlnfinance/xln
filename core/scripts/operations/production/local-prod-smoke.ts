#!/usr/bin/env bun

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { runNativeRestartWorker } from './native-restart';
import { recordSelectiveRerunPass } from '../../e2e/harness/selective-rerun/ledger';
import { runWalletBrowserGate } from './browser/wallet-gate';
import type { startLocalGrowth } from '../../../node/orchestrator/mesh/local-growth';
import { parseProfile } from '../../../entity/profile';
import { verifyProfileSignature } from '../../../entity/profile/profile-signing';
import { hubReach } from '../../../entity/profile/hub-reach';
import { HUB_MESH_TOKEN_ID } from '../../../node/orchestrator/mesh/mesh-common';
import { appendFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Level } from 'level';
import { readStorageHead } from '../../../node/storage';
import type { StorageHead } from '../../../node/storage/types';
import { RemoteRuntimeAdapter } from '../../../node/api/runtime-adapter/remote';
import {
  E2E_FATAL_LOG_TAIL_LINES,
  createIncrementalRuntimeFatalLogScanner,
  tailLog,
} from '../../e2e/harness/e2e-fatal-log-monitor';
import { stopProcessGroup } from '../../e2e/runners/process-group';
import {
  getHubMeshBudgetElapsedMs,
  hubMeshPhaseOffsets,
  orchestratorReadyStages,
  type HubMeshPhaseTimings,
} from '../bootstrap/bootstrap-stage-budget';
import {
  evaluateMmHealthProbeFailure,
  formatMarketMakerStall,
  type MarketMakerStallInfo,
  trackCausalProgress,
  type CausalProgressState,
} from '../bootstrap/bootstrap-progress';
import {
  acquireLocalTestPortLease,
  acquireLocalHltLaneLease,
  assertLocalTestPortsFree,
  LOCAL_TEST_STACK_BASES,
  buildInheritedLocalTestLeaseEnv,
  stripAmbientLocalStackEnv,
} from '../../e2e/harness/local-test-port-lease';
import {
  parseAdversaryProfile,
  runAdversaryProfile,
  type MeshHealthPayload,
} from '../../../scenarios/cross-j/mm-mesh-adversary';
import { requireBoundaryRecord } from '../../../protocol/boundary-validation';
import { assertRestartMatchesLive, readRestoredRustBilateralHeads } from '../hlt/rust/rust-h1-bilateral';
import { parseSameLoadSchedule } from '../hlt/workload/load-schedule';
import { hltLanePortsPerSlot } from '../hlt/lanes/lane-port-capacity';
import { hltAuthorityEvidenceRecording } from '../hlt/authority-evidence-policy';
import {
  STAND_LOCK_DISABLE_ENV,
  STAND_LOCK_TOKEN_ENV,
  acquireStandLock,
  inheritedStandLock,
  releaseStandLock,
  type StandLockGrant,
} from '../../../../tools/stand-lock';
import { HUB_COUNT } from '../../../config/constants';
import { readBooleanEnv } from '../../../config/environment';
import { safeStringify } from '../../../protocol/serialization';
import { assertRustHubBinaryFresh } from '../../../node/orchestrator/process/hub-engine-plan';
import { resetOwnedLocalRunRoot } from '../../e2e/harness/local-run-root';
import {
  awaitExternalLoad,
  awaitRemoteStackReady,
  copyRemoteStackFiles,
  HLT_STACK_DIR_ENV,
  openRemoteStackTunnel,
  remoteStackFromEnv,
  reportRemoteLoadDone,
  STACK_PORT_BASE_ENV,
  STACK_ROLE_ENV,
  startRemoteStack,
} from '../hlt/remote/remote-stack';
import {
  decodeLoadFrame,
  decodeRuntimeManifestEntries,
  type LoadFrame,
} from '../hlt/boundary/worker-boundary';
import { endWithParent } from '../../../support/process/owned-chain';

type ManagedProcess = {
  name: string;
  proc: ChildProcess;
  command: string;
  args: string[];
  env: Record<string, string>;
};

type EpochRotationEvidence = {
  runtime: 'H1' | 'H2' | 'H3' | 'MM';
  currentHeight: number;
  previousHeight: number;
  latestSnapshotHeight: number;
  epochMaxBytes: number;
};

type HealthPayload = {
  coreOk?: boolean;
  systemOk?: boolean;
  system?: { relay?: boolean };
  hubs?: Array<{ online?: boolean; quiescence?: RuntimeQuiescenceHealth | null }>;
  hubMesh?: { ok?: boolean; direct?: { openLinkCount?: number } };
  marketMaker?: {
    ok?: boolean;
    entityId?: string | null;
    quiescence?: RuntimeQuiescenceHealth | null;
    startupPhase?: string | null;
    expectedOffersPerHub?: number;
    hubs?: Array<{
      offers?: number;
      ready?: boolean;
      depthReady?: boolean;
      blockers?: unknown[];
      pairs?: Array<{ offers?: number; ready?: boolean; depthReady?: boolean; expectedOffers?: number }>;
    }>;
    cross?: {
      ok?: boolean;
      expectedRoutes?: number;
      routes?: Array<{
        offers?: number;
        ready?: boolean;
        depthReady?: boolean;
        blockers?: unknown[];
        pairs?: Array<{ offers?: number; ready?: boolean; depthReady?: boolean; expectedOffers?: number }>;
      }>;
    };
  };
  custody?: { ok?: boolean };
  bootstrapReserves?: { ok?: boolean; targetMet?: boolean };
  reset?: {
    inProgress?: boolean;
    lastError?: string | null;
    startedAt?: number | null;
    completedAt?: number | null;
  };
  timings?: HubMeshPhaseTimings;
  degraded?: string[];
  bootstrap?: BootstrapHashInfo;
};

type RuntimeQuiescenceHealth = {
  pendingRuntimeWork?: number;
  pendingAccountFrames?: number;
  accountMempoolTxs?: number;
};

type BootstrapHashInfo = {
  readyHash?: string | null;
  runtimeStateHash?: string | null;
  entityStateHash?: string | null;
  restoredEntityStateHash?: string | null;
  readyAt?: number | null;
};

type MarketMakerInfoPayload = {
  bootstrap?: BootstrapHashInfo;
  runtimeBacklog?: {
    runtimeTxs?: number;
    entityInputs?: number;
    jInputs?: number;
    processing?: boolean;
  };
};

type MarketMakerDirectHealthPayload = {
  ok?: boolean;
  startupPhase?: string | null;
  bootstrap?: BootstrapHashInfo;
  marketMaker?: NonNullable<HealthPayload['marketMaker']>;
};

type BootstrapStage = {
  stage: string;
  elapsedMs: number;
  at: string;
  details?: unknown;
};

type BootstrapMetrics = {
  schema: 'xln-local-prod-bootstrap-benchmark-v1';
  elapsedMs: number;
  stages: BootstrapStage[];
  bootstrapHash: string;
  runtimeStateHash: string;
  entityStateHash: string;
  restoredEntityStateHash: string | null;
  workDir: string;
  eventsJsonl: string;
  marketMakerEventsJsonl: string;
  epochRotations?: EpochRotationEvidence[];
  templateDir?: string;
};

const repoRoot = process.cwd();
if (process.env['XLN_HLT_ENGINE'] === 'rust') {
  assertRustHubBinaryFresh(repoRoot, process.env['XLN_RSCORE_BINARY']);
}
const PROFILING_ENV_KEYS = [
  'XLN_RUNTIME_PROCESS_PROFILE', 'XLN_RUNTIME_APPLY_PROFILE',
  'XLN_RUNTIME_PROCESS_SLOW_MS', 'XLN_RUNTIME_APPLY_SLOW_MS',
  'XLN_ENTITY_FRAME_PROFILE', 'XLN_ENTITY_FRAME_SLOW_MS',
  'XLN_ENTITY_STATE_ROOT_PROFILE', 'XLN_ACCOUNT_STATE_ROOT_PROFILE',
  'XLN_STORAGE_VERBOSE', 'XLN_RUNTIME_OP_COUNTERS', 'XLN_RUNTIME_OP_COUNTERS_DIR',
  'XLN_RUNTIME_BOUNDARY_AUDIT', 'XLN_RUNTIME_OP_CALLSITES',
  'XLN_RUNTIME_SAMPLING_PROFILE', 'XLN_RUNTIME_SAMPLING_PROFILE_DIR',
  'XLN_LOG_LEVEL', 'XLN_LOG_SCOPES',
  'XLN_HUB_LOG_LEVEL', 'XLN_LOAD_LANE_LOG_LEVEL', 'XLN_ENTITY_PROPOSAL_TRACE', 'XLN_HEAVY_LOGS',
  'XLN_STORAGE_FRAME_ENCODE_PROFILE',
  'XLN_CRYPTO_POOL_WORKERS', 'XLN_CRYPTO_SIGN_WORKERS',
  'XLN_RSCORE_BINARY',
  // Rust account authority, enabled per hub (XLN_HUB_RSCORE_AUTHORITY_H1=1).
  // The mesh runs every hub in one orchestrator, so this is never a
  // process-wide switch: an Entity the engine cannot sign for must not be
  // handed to it by inheritance.
  'XLN_RSCORE_AUTHORITY_WORKERS', 'XLN_RSCORE_AUTHORITY_RECORD',
  'XLN_RSCORE_PROFILE_ENTITY',
  'XLN_RSCORE_PROFILE_PROJECTION',
] as const;
if (process.env['XLN_LOCAL_PROD_SMOKE_PORT_BASE'] !== undefined) {
  throw new Error('LOCAL_PROD_SMOKE_PORT_OVERRIDE_FORBIDDEN');
}
// Several agents drive this repository from separate worktrees on one Mac.
// The port lease below only prevents socket collisions; two stands sharing 32
// cores still invalidate each other's numbers, so serialize on CPU first and
// let the port lease resolve trivially afterwards.
const standLock: StandLockGrant | null =
  process.env[STAND_LOCK_DISABLE_ENV] === '1' || process.env[STAND_LOCK_TOKEN_ENV]
    ? null
    : await acquireStandLock({
        reason: `local-prod-smoke:${String(process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE'] || 'default')}`,
        waitMs: Number(process.env['XLN_STAND_LOCK_WAIT_MS'] || '1800000'),
      });
if (standLock) {
  // Children of this stand inherit the grant instead of deadlocking on it.
  process.env[STAND_LOCK_TOKEN_ENV] = standLock.token;
  process.on('exit', () => releaseStandLock(standLock));
}
if (process.env['XLN_HLT_ENGINE'] === 'rust' && !standLock && !inheritedStandLock()) {
  throw new Error('NATIVE_H1_STAND_REQUIRED');
}
// A stack started for a generator on another machine takes the lane that generator already holds
// there: a hub advertises its own port numbers and the tunnel must land on the same ones.
const stackRole = process.env[STACK_ROLE_ENV] === 'stack';
if (process.env[STACK_ROLE_ENV] !== undefined && !stackRole) {
  throw new Error(`LOCAL_PROD_SMOKE_LOAD_ROLE_INVALID:${String(process.env[STACK_ROLE_ENV])}`);
}
const requestedStackPortBase = stackRole ? Number(process.env[STACK_PORT_BASE_ENV]) : null;
if (requestedStackPortBase !== null && !(LOCAL_TEST_STACK_BASES as readonly number[]).includes(requestedStackPortBase)) {
  throw new Error(`LOCAL_PROD_SMOKE_STACK_PORT_BASE_INVALID:${String(process.env[STACK_PORT_BASE_ENV])}`);
}
const localTestLease = await acquireLocalTestPortLease({
  requiredOffsets: [0, 1, 2, 3, 4, 7, 8, 10, 11, 12, 13, 14],
  ...(requestedStackPortBase === null ? {} : { slotBases: [requestedStackPortBase], timeoutMs: 10_000 }),
});
const inheritedProcessEnv = stripAmbientLocalStackEnv(process.env);
const hltUsers = Number(process.env['XLN_HLT_USERS'] || '0');
const hltLaneLease = Number.isSafeInteger(hltUsers) && hltUsers > 0
  ? await acquireLocalHltLaneLease(hltLanePortsPerSlot(hltUsers))
  : null;
if (Number.isSafeInteger(hltUsers) && hltUsers > 0) {
  if (!hltLaneLease) throw new Error('LOCAL_PROD_HLT_LANE_LEASE_MISSING');
  // The baseline isolates Hub consensus: relay remains discovery-only until
  // hub-direct 1000 swaps/s + 1000 payments/s is proven with zero Account loss.
  if (hltAuthorityEvidenceRecording(process.env)) {
    delete inheritedProcessEnv['XLN_HLT_DIRECT_ONLY'];
  } else {
    inheritedProcessEnv['XLN_HLT_DIRECT_ONLY'] = '1';
  }
  inheritedProcessEnv['XLN_GOSSIP_PROFILE_LOOKUP_PER_CLIENT_LIMIT'] =
    process.env['XLN_GOSSIP_PROFILE_LOOKUP_PER_CLIENT_LIMIT'] || String(Math.max(64, hltUsers));
  inheritedProcessEnv['XLN_GOSSIP_PROFILE_LOOKUP_GLOBAL_LIMIT'] =
    process.env['XLN_GOSSIP_PROFILE_LOOKUP_GLOBAL_LIMIT'] || String(Math.max(1_000, hltUsers * 4));
  inheritedProcessEnv['XLN_HLT_LANE_PORTS_PER_SLOT'] = String(hltLanePortsPerSlot(hltUsers));
  inheritedProcessEnv['XLN_HLT_LANE_PORT_BASE'] = String(hltLaneLease.basePort);
  if (process.env['XLN_HLT_ENGINE'] === 'rust') {
    // The native Runtime owns H1 from genesis. Keep the authority workload on
    // its one configured Entity; HLT must never stage H1 through the retired
    // TypeScript authority/cutover path before measuring Rust.
    inheritedProcessEnv['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] = '1';
  }
}
const portBase = localTestLease.basePort;

const rpcPort = portBase;
const rpc2Port = portBase + 1;
const apiPort = portBase + 4;
const custodyPort = portBase + 7;
const custodyDaemonPort = portBase + 8;
const nodePortBase = portBase + 10;
// The mesh hosts HUB_COUNT hubs on nodePortBase+0..HUB_COUNT-1; the market
// maker takes the next port. Hard-coding +3 polls a hub once the mesh grows.
const marketMakerApiPort = nodePortBase + HUB_COUNT;
// Child tools resolve relative paths from their own config directories (e.g.
// Playwright's ui/). Resolve once so logs, reports and state share one owner.
const workDir = resolve(process.env['XLN_LOCAL_PROD_SMOKE_DIR'] || join(tmpdir(), `xln-local-prod-smoke-${portBase}`));
const templateDir = String(process.env['XLN_LOCAL_PROD_SMOKE_TEMPLATE_DIR'] || '').trim();
const useSnapshotTemplate = templateDir.length > 0;
const hltH1Only = readBooleanEnv('XLN_HLT_H1_ONLY', false);
const hltWorkloadMode = String(process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE'] || '');
if (hltH1Only && HUB_COUNT !== 1) {
  throw new Error(`LOCAL_PROD_SMOKE_H1_ONLY_REQUIRES_ONE_HUB:${HUB_COUNT}`);
}
// One machine writing the disks of a whole population measures its disk, not the Hub. A run of a few
// users is made to be watched, never to be timed, so it may keep every participant's journal.
const MAX_RECORDED_LOAD_USERS = 100;
if (readBooleanEnv('XLN_HLT_WARM_TOPOLOGY', false) ||
    (readBooleanEnv('XLN_HLT_LANE_PERSISTENCE', false) && !(hltUsers > 0 && hltUsers <= MAX_RECORDED_LOAD_USERS))) {
  throw new Error('LOCAL_PROD_SMOKE_LOAD_USERS_MUST_BE_EPHEMERAL');
}
const children: ManagedProcess[] = [];
// Load drivers inherit the launcher's stdout/stderr. They have a process
// group to clean up but no separate daemon log for the fatal-log scanner.
const activeLoadDrivers = new Set<ChildProcess>();
const marketMakerInfoLatencyMaxMs = Math.max(
  250,
  Number(process.env['XLN_LOCAL_PROD_SMOKE_MM_INFO_MAX_MS'] || '5000'),
);
const postBootstrapStabilityMs = Math.max(
  0,
  Number(process.env['XLN_LOCAL_PROD_SMOKE_POST_BOOTSTRAP_STABILITY_MS'] || '2000'),
);
const requireEpochRotation = process.env['XLN_LOCAL_PROD_SMOKE_REQUIRE_EPOCH_ROTATION'] === '1';
const expectedEpochMaxBytes = Number(process.env['XLN_STORAGE_EPOCH_MAX_BYTES'] || '0');
if (
  requireEpochRotation &&
  (!Number.isSafeInteger(expectedEpochMaxBytes) || expectedEpochMaxBytes < 1)
) {
  throw new Error(`LOCAL_PROD_SMOKE_EPOCH_MAX_BYTES_INVALID:${String(expectedEpochMaxBytes)}`);
}
const smokeStartedAt = Date.now();
const stages: BootstrapStage[] = [];
const recordedStages = new Set<string>();
let fatalStageBudgetError: string | null = null;
const fatalLogScannersByPath = new Map<string, ReturnType<typeof createIncrementalRuntimeFatalLogScanner>>();
const eventsJsonlPath = process.env['XLN_LOCAL_PROD_SMOKE_EVENTS_JSONL'] || join(workDir, 'bootstrap-events.jsonl');
const marketMakerEventsJsonlPath =
  process.env['XLN_MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL'] || join(workDir, 'mm-bootstrap-events.jsonl');
const enforceStageBudgets = process.env['XLN_LOCAL_PROD_SMOKE_ENFORCE_STAGE_BUDGETS'] === '1';
const healthPollMaxMs = Math.max(
  250,
  Number(process.env['XLN_LOCAL_PROD_SMOKE_HEALTH_POLL_MAX_MS'] || '2000'),
);
const marketMakerHealthPollMaxMs = Math.max(
  250,
  Number(process.env['XLN_LOCAL_PROD_SMOKE_MM_HEALTH_POLL_MAX_MS'] || '5000'),
);
const bootstrapNoProgressFatalMs = Math.max(
  1_000,
  Number(process.env['XLN_LOCAL_PROD_SMOKE_NO_PROGRESS_FATAL_MS'] || '60000'),
);
const healthPollIntervalMs = Math.max(
  100,
  Number(process.env['XLN_LOCAL_PROD_SMOKE_HEALTH_POLL_INTERVAL_MS'] || '250'),
);
const stageBudgetsMs = {
  hubMesh: Math.max(1, Number(process.env['XLN_LOCAL_PROD_SMOKE_HUB_MESH_BUDGET_MS'] || '20000')),
  sameChain: Math.max(1, Number(process.env['XLN_LOCAL_PROD_SMOKE_SAME_CHAIN_BUDGET_MS'] || '30000')),
  cross: Math.max(1, Number(process.env['XLN_LOCAL_PROD_SMOKE_CROSS_BUDGET_MS'] || '300000')),
};

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type RestartProcessIds = Readonly<{ before: number; after: number }>;
type RustAuthorityHead = Readonly<{
  height: number;
  runtimeFrameHash: string;
  accountsRoot: string;
}>;

/**
 * Population flags for HLT. When `XLN_HLT_USERS` is set the run is described as
 * an economy and every derived quantity comes from it.
 */
const hltEconomyArgs = (): string[] => {
  const users = process.env['XLN_HLT_USERS'];
  if (!users) return [];
  const optional = ([
    ['--rate-per-user', 'XLN_HLT_RATE_PER_USER'],
    ['--duration-s', 'XLN_HLT_DURATION_S'],
    ['--mix', 'XLN_HLT_MIX'],
    ['--base-token', 'XLN_HLT_BASE_TOKEN'],
    ['--quote-token', 'XLN_HLT_QUOTE_TOKEN'],
    ['--hubs', 'XLN_HLT_HUBS'],
    ['--market-makers', 'XLN_HLT_MARKET_MAKERS'],
    ['--payment-amount-min', 'XLN_HLT_PAYMENT_AMOUNT_MIN'],
    ['--payment-amount-max', 'XLN_HLT_PAYMENT_AMOUNT_MAX'],
  ] as const).flatMap(([flag, variable]) => {
    const value = process.env[variable];
    return value ? [flag, value] : [];
  });
  return ['--users', users, ...optional];
};

// One machine runs both halves unless `XLN_HLT_STACK_MACHINE` names another machine of the
// caller's test environment. Then this process is the generator: it starts the stack there in the
// `stack` role, which brings the hubs up and waits for the verdict.
const remoteStack = stackRole
  ? null
  : remoteStackFromEnv(process.env, `${basename(workDir).slice(0, 60)}-${randomBytes(6).toString('hex')}`);
const externalLoadWaitMs = Number(process.env['XLN_LOCAL_PROD_SMOKE_EXTERNAL_LOAD_WAIT_MS'] || '1800000');
if (!Number.isSafeInteger(externalLoadWaitMs) || externalLoadWaitMs <= 0) {
  throw new Error(`LOCAL_PROD_SMOKE_EXTERNAL_LOAD_WAIT_INVALID:${String(process.env['XLN_LOCAL_PROD_SMOKE_EXTERNAL_LOAD_WAIT_MS'])}`);
}

const restartNativeUsers = hltH1Only && process.env['XLN_HLT_ENGINE'] === 'rust' &&
  hltWorkloadMode === 'same' && process.env['XLN_HLT_DURATION_S'] === '20' &&
  process.env['XLN_LOCAL_PROD_SMOKE_AUTHORITY_RESTART'] === '1';

const runProductionSwapWorker = async (
  mode: string,
  swaps: string,
  lanes: string,
  rounds: string,
  cadenceMs: string,
  laneOffset = '0',
  restartProcessIds?: RestartProcessIds,
): Promise<void> => {
  if (stackRole) {
    await awaitExternalLoad(workDir, portBase, externalLoadWaitMs);
    return;
  }
  const worker = join(
    repoRoot,
    'core/scripts/operations/hlt/hlt.ts',
  );
  const economy = mode === 'same' || mode === 'payments' || mode === 'mixed' ? hltEconomyArgs() : [];
  const args = [
    worker,
    '--work-dir', workDir,
    '--port-base', String(portBase),
    '--mode', mode,
    ...(economy.length > 0 ? economy : [
      '--swaps', swaps,
      '--lanes', lanes,
      '--rounds', rounds,
      '--cadence-ms', cadenceMs,
    ]),
    '--lane-offset', laneOffset,
    ...(restartProcessIds ? [
      '--server-pid-before-restart', String(restartProcessIds.before),
      '--server-pid-after-restart', String(restartProcessIds.after),
    ] : []),
  ];
  if (restartNativeUsers) {
    await runNativeRestartWorker({
      args, cwd: repoRoot, env: inheritedProcessEnv, workDir, users: hltUsers,
      restart: runAuthorityCheckpointRestart,
      track: proc => {
        activeLoadDrivers.add(proc);
        return () => { activeLoadDrivers.delete(proc); };
      },
    });
    recordStage('rscore-authority-restart:reconnected', { users: hltUsers });
    return;
  }
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, env: inheritedProcessEnv, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`LOCAL_PROD_SMOKE_SWAP_LOAD_FAILED:${mode}:${String(result.status)}`);
  }
};

const runProductionSwapLoadSmoke = async (): Promise<void> => {
  if (process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE'] !== '1') return;
  const swaps = process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SWAPS'] || '1';
  const lanes = process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_LANES'] || '1';
  const rounds = process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_ROUNDS'] || '1';
  const cadenceMs = process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_CADENCE_MS'] || '1000';
  const mode = process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE'] || 'same';
  if (mode !== 'same' && mode !== 'cross' && mode !== 'payments' && mode !== 'mixed') {
    throw new Error(`LOCAL_PROD_SMOKE_SWAP_LOAD_MODE_INVALID:${mode}`);
  }
  const scheduleRaw = process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SCHEDULE'];
  if (scheduleRaw !== undefined) {
    if (mode !== 'same') throw new Error('LOCAL_PROD_SMOKE_SWAP_LOAD_SCHEDULE_REQUIRES_SAME');
    if (process.env['XLN_HLT_USERS']) throw new Error('LOCAL_PROD_SMOKE_SWAP_LOAD_SCHEDULE_CONFLICTS_WITH_ECONOMY');
    for (const stage of parseSameLoadSchedule(scheduleRaw)) {
      recordStage('production-swap-load:start', stage);
      await runProductionSwapWorker(mode, String(stage.swaps), String(stage.lanes), rounds, cadenceMs, String(stage.laneOffset));
      const source = join(workDir, 'production-swap-load-report.json');
      const target = join(workDir, `production-swap-load-report-${stage.swaps}-${stage.lanes}.json`);
      renameSync(source, target);
      recordStage('production-swap-load:complete', { ...stage, report: target });
    }
    return;
  }
  recordStage('production-swap-load:start', { mode, burstSize: swaps, lanes });
  await runProductionSwapWorker(mode, swaps, lanes, rounds, cadenceMs);
  recordStage('production-swap-load:complete', { mode, burstSize: swaps, lanes });
  if (process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_RECOVERY'] !== '1') return;
  if (mode !== 'cross' || swaps !== '1') {
    throw new Error('LOCAL_PROD_SMOKE_SWAP_LOAD_RECOVERY_REQUIRES_CROSS_N1');
  }
  recordStage('production-swap-load:restart-start');
  const restartProcessIds = await restartManaged('server');
  await waitForHealth();
  recordStage('production-swap-load:restart-ready');
  await runProductionSwapWorker('cross-recovery', '1', '1', '1', '1000', '0', restartProcessIds);
  recordStage('production-swap-load:recovery-complete');
};

const recordStage = (stage: string, details?: unknown): void => {
  const entry: BootstrapStage = {
    stage,
    elapsedMs: Date.now() - smokeStartedAt,
    at: new Date().toISOString(),
    ...(details === undefined ? {} : { details }),
  };
  stages.push(entry);
  emitDebugEvent('stage', { stage, details });
  console.log(`[local-prod-smoke] stage ${JSON.stringify(entry)}`);
};

const recordStageOnce = (stage: string, details?: unknown): void => {
  if (recordedStages.has(stage)) return;
  recordedStages.add(stage);
  recordStage(stage, details);
};

const isHash64 = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:0x)?[a-f0-9]{64}$/i.test(value);

const normalizeError = (error: unknown): Record<string, unknown> => {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return { message: String(error) };
};

function emitDebugEvent(event: string, fields: Record<string, unknown> = {}): void {
  const record = {
    schema: 'xln-bootstrap-debug-event-v1',
    at: new Date().toISOString(),
    elapsedMs: Date.now() - smokeStartedAt,
    event,
    ...fields,
  };
  try {
    mkdirSync(workDir, { recursive: true });
    appendFileSync(eventsJsonlPath, `${JSON.stringify(record)}\n`);
  } catch (error) {
    console.error(
      `[local-prod-smoke] DEBUG_EVENT_WRITE_FAILED path=${eventsJsonlPath} ` +
      `error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const isPortOpen = async (port: number): Promise<boolean> => {
  return await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (open: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(750);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
};

const assertPortsFree = async (ports: number[]): Promise<void> => {
  const busy: number[] = [];
  for (const port of ports) {
    if (await isPortOpen(port)) busy.push(port);
  }
  if (busy.length > 0) {
    throw new Error(`LOCAL_PROD_SMOKE_PORTS_BUSY: ${busy.join(',')}`);
  }
};

const logPath = (name: string): string => join(workDir, `${name}.log`);

const assertNoFatalChildLogs = (stage: string): void => {
  for (const child of children) {
    const path = logPath(child.name);
    let scanner = fatalLogScannersByPath.get(path);
    if (!scanner) {
      scanner = createIncrementalRuntimeFatalLogScanner(path);
      fatalLogScannersByPath.set(path, scanner);
    }
    const hit = scanner.scan();
    if (hit) {
      const tail = tailLog(path, E2E_FATAL_LOG_TAIL_LINES);
      emitDebugEvent('fatal-log-hit', {
        stage,
        process: child.name,
        file: path,
        lineNumber: hit.lineNumber,
        pattern: hit.pattern,
        line: hit.line,
        tail,
      });
      throw new Error(
        `LOCAL_PROD_SMOKE_FATAL_LOG marker=${hit.pattern} process=${child.name} ` +
        `file=${path} line=${hit.lineNumber} events=${eventsJsonlPath}\n` +
        `${hit.lineNumber}: ${hit.line}\n` +
        `--- last ${E2E_FATAL_LOG_TAIL_LINES} lines (${path}) ---\n${tail}`,
      );
    }
  }
};

const startManaged = (
  name: string,
  command: string,
  args: string[],
  env: Record<string, string>,
): ManagedProcess => {
  mkdirSync(workDir, { recursive: true });
  const out = openSync(logPath(name), 'a');
  const proc = spawn(command, args, {
    cwd: repoRoot,
    detached: true,
    env: {
      ...inheritedProcessEnv,
      ...env,
    },
    stdio: ['ignore', out, out],
  });
  closeSync(out);
  endWithParent(proc, { group: true });
  const managed = { name, proc, command, args: [...args], env: { ...env } };
  children.push(managed);
  return managed;
};

const restartManaged = async (name: string): Promise<RestartProcessIds> => {
  const current = children.findLast(child => child.name === name && child.proc.exitCode === null);
  if (!current?.proc.pid) throw new Error(`LOCAL_PROD_SMOKE_PROCESS_NOT_RUNNING:${name}`);
  const before = current.proc.pid;
  await stopProcessGroup({
    pid: before,
    termTimeoutMs: 5_000,
    killTimeoutMs: 5_000,
    timeoutError: `LOCAL_PROD_SMOKE_RESTART_TIMEOUT:name=${name}:pid=${current.proc.pid}`,
  });
  if (name === 'server' && restartNativeUsers) {
    // The new writer may commit while its supervisor is still booting.
    // Preserve the closed WAL at the exact pre-restart head for TS replay.
    cpSync(join(workDir, 'prod-mesh', 'h1', 'rscore-native'), join(workDir, 'hlt-rust-wal-before-restart'),
      { recursive: true, force: false, errorOnExist: true });
  }
  const restarted = startManaged(current.name, current.command, current.args, current.env);
  const after = restarted.proc.pid;
  if (!after || after === before) throw new Error(`LOCAL_PROD_SMOKE_PROCESS_NOT_REPLACED:${name}:${before}`);
  return { before, after };
};

const readH1AuthorityFrame = async (height: number | 'latest'): Promise<LoadFrame> => {
  const manifestPath = join(workDir, 'prod-mesh', 'runtime-import-manifest.json');
  const entries = decodeRuntimeManifestEntries(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown);
  const matches = entries.filter(entry => entry.label === 'H1');
  const entry = matches[0];
  if (matches.length !== 1 || !entry) throw new Error('LOCAL_PROD_SMOKE_AUTHORITY_H1_ENTRY_NOT_UNIQUE');
  const adapter = new RemoteRuntimeAdapter();
  try {
    await adapter.connect({
      mode: 'remote',
      wsUrl: entry.wsUrl,
      authKey: entry.token,
      requestTimeoutMs: 10_000,
    });
    return decodeLoadFrame(await adapter.read<unknown>(`frame/${String(height)}`));
  } finally {
    adapter.disconnect();
  }
};

const readRustH1AuthorityHead = (view: 'startup' | 'live'): RustAuthorityHead => {
  const current = fetchJsonWithCurl<Record<string, unknown>>(
    `http://127.0.0.1:${String(nodePortBase)}/api/info`,
    2_000,
    'RUST_H1_AUTHORITY_HEAD',
  );
  const info = view === 'startup' ? requireBoundaryRecord(current['startupHead'], 'RUST_STARTUP_HEAD') : current;
  const height = info['height'];
  const runtimeFrameHash = String(info['runtimeFrameHash'] ?? '');
  const accountsRoot = String(info['accountsRoot'] ?? '');
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1) {
    throw new Error(`RUST_H1_AUTHORITY_HEIGHT_INVALID:${String(info['height'])}`);
  }
  if (!isHash64(runtimeFrameHash) || !isHash64(accountsRoot)) {
    throw new Error(`RUST_H1_AUTHORITY_ROOT_INVALID:${runtimeFrameHash}:${accountsRoot}`);
  }
  return { height, runtimeFrameHash, accountsRoot };
};

const quiesceRuntime = (port: number, label: string): void => {
  const maxMs = 5_000;
  const result = spawnSync('curl', [
    '-sS', '--max-time', '5', '-X', 'POST',
    `http://127.0.0.1:${String(port)}/api/control/core/quiesce`,
  ], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: maxMs + 500,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label}_QUIESCE_FAILED:status=${String(result.status)}:` +
      `${result.error?.message ?? String(result.stderr || '').trim()}`,
    );
  }
  const payload = JSON.parse(String(result.stdout || '')) as Record<string, unknown>;
  if (payload['ok'] !== true) {
    throw new Error(`${label}_QUIESCE_REJECTED:${safeStringify(payload)}`);
  }
};

const assertManagedRunning = (name: 'server' | 'anvil' | 'anvil2'): void => {
  const child = children.findLast(entry => entry.name === name);
  if (!child) throw new Error(`LOCAL_PROD_SMOKE_${name.toUpperCase()}_MISSING`);
  const { exitCode, signalCode } = child.proc;
  if (exitCode !== null || signalCode !== null) {
    throw new Error(`LOCAL_PROD_SMOKE_${name.toUpperCase()}_EXITED:code=${exitCode}:signal=${signalCode}:log=${logPath(name)}`);
  }
};

const waitForRustH1AuthorityHead = async (): Promise<RustAuthorityHead> => {
  // Replay a cold database under the stand's startup budget. At 20k swaps
  // the WAL alone may take more than ten seconds to restore on this host.
  const deadline = Date.now() + 60_000;
  let lastError = 'RUST_H1_AUTHORITY_NOT_READY';
  while (Date.now() < deadline) {
    assertManagedRunning('server');
    try {
      return readRustH1AuthorityHead('startup');
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(lastError);
};

const waitForStableRustH1AuthorityHead = async (): Promise<RustAuthorityHead> => {
  const deadline = Date.now() + 5_000;
  let previous: RustAuthorityHead | null = null;
  let stableSamples = 0;
  while (Date.now() < deadline) {
    const current = readRustH1AuthorityHead('live');
    if (
      previous?.height === current.height &&
      previous.runtimeFrameHash === current.runtimeFrameHash &&
      previous.accountsRoot === current.accountsRoot
    ) {
      stableSamples += 1;
      if (stableSamples === 2) return current;
    } else {
      stableSamples = 0;
    }
    previous = current;
    await sleep(100);
  }
  throw new Error('RUST_H1_AUTHORITY_HEAD_NOT_STABLE');
};

const runAuthorityCheckpointRestart = async (): Promise<void> => {
  const configured = String(process.env['XLN_LOCAL_PROD_SMOKE_AUTHORITY_RESTART'] ?? '').trim();
  if (!configured) return;
  if (configured !== '1') throw new Error(`LOCAL_PROD_SMOKE_AUTHORITY_RESTART_INVALID:${configured}`);
  if (process.env['XLN_HLT_ENGINE'] === 'rust') {
    if (hltWorkloadMode !== 'payments') quiesceRuntime(marketMakerApiPort, 'MARKET_MAKER');
    const before = await waitForStableRustH1AuthorityHead();
    quiesceRuntime(nodePortBase, 'RUST_H1_AUTHORITY');
    recordStage('rscore-authority-restart:start', before);
    const processIds = await restartManaged('server');
    const restored = await waitForRustH1AuthorityHead();
    if (
      restored.height !== before.height ||
      restored.runtimeFrameHash !== before.runtimeFrameHash ||
      restored.accountsRoot !== before.accountsRoot
    ) {
      throw new Error(
        `LOCAL_PROD_SMOKE_RUST_AUTHORITY_CHECKPOINT_DIVERGED:` +
        `${safeStringify(before)}:${safeStringify(restored)}`,
      );
    }
    if (hltWorkloadMode === 'same' && process.env['XLN_HLT_DURATION_S'] === '20') {
      const rawPlan: unknown = JSON.parse(readFileSync(join(workDir, 'hlt-rust-bilateral-restart.json'), 'utf8'));
      const bilateralRestored = await readRestoredRustBilateralHeads(
        `http://127.0.0.1:${nodePortBase}`, rawPlan, restored,
      );
      const live: unknown = JSON.parse(readFileSync(join(workDir, 'hlt-rust-h1-live.json'), 'utf8'));
      assertRestartMatchesLive(bilateralRestored, live, hltUsers);
      const evidence = join(workDir, 'hlt-rust-restart-head.json');
      writeFileSync(`${evidence}.tmp`, safeStringify(restored), { flag: 'wx', mode: 0o600 });
      renameSync(`${evidence}.tmp`, evidence);
      recordStage('rscore-authority-restart:accounts-verified', bilateralRestored);
    }
    // Compare the original durable head first, then let the supervisor finish
    // reconnecting the other processes before declaring restart complete.
    await waitForHealth();
    recordStage('rscore-authority-restart:complete', { processIds, before, restored });
    console.log(
      `HLT_RSCORE_RESTART_CHECKPOINT_OK beforePid=${processIds.before} ` +
      `afterPid=${processIds.after} height=${before.height} ` +
      `root=${before.runtimeFrameHash}`,
    );
    return;
  }
  const before = await readH1AuthorityFrame('latest');
  recordStage('rscore-authority-restart:start', before);
  const processIds = await restartManaged('server');
  await waitForHealth();
  const [restored, latest] = await Promise.all([
    readH1AuthorityFrame(before.height),
    readH1AuthorityFrame('latest'),
  ]);
  if (restored.height !== before.height || restored.canonicalStateHash !== before.canonicalStateHash) {
    throw new Error(
      `LOCAL_PROD_SMOKE_AUTHORITY_CHECKPOINT_DIVERGED:` +
      `${before.height}:${before.canonicalStateHash}:` +
      `${restored.height}:${restored.canonicalStateHash}`,
    );
  }
  if (latest.height < before.height) {
    throw new Error(`LOCAL_PROD_SMOKE_AUTHORITY_HEIGHT_REGRESSED:${before.height}:${latest.height}`);
  }
  recordStage('rscore-authority-restart:complete', { processIds, before, restored, latest });
  console.log(
    `HLT_RSCORE_RESTART_CHECKPOINT_OK beforePid=${processIds.before} afterPid=${processIds.after} ` +
    `height=${before.height} root=${before.canonicalStateHash} latestHeight=${latest.height}`,
  );
};

const readClosedStorageHead = async (path: string): Promise<StorageHead> => {
  const db = new Level<Buffer, Buffer>(path, {
    valueEncoding: 'buffer',
    keyEncoding: 'binary',
  });
  await db.open();
  try {
    const head = await readStorageHead(db);
    if (!head) throw new Error(`LOCAL_PROD_SMOKE_STORAGE_HEAD_MISSING:${path}`);
    return head;
  } finally {
    await db.close();
  }
};

const inspectEpochRotations = async (): Promise<EpochRotationEvidence[]> => {
  const runtimes = [
    ['H1', 'h1'],
    ['H2', 'h2'],
    ['H3', 'h3'],
    ['MM', 'mm'],
  ] as const;
  const evidence: EpochRotationEvidence[] = [];
  for (const [runtime, directory] of runtimes) {
    const runtimeDir = join(workDir, 'prod-mesh', directory);
    const currentEntry = readdirSync(runtimeDir).find(entry => entry.endsWith('-storage-current'));
    if (!currentEntry) {
      throw new Error(`LOCAL_PROD_SMOKE_STORAGE_CURRENT_MISSING:${runtime}:${runtimeDir}`);
    }
    const baseName = currentEntry.slice(0, -'-storage-current'.length);
    const currentPath = join(runtimeDir, currentEntry);
    const walPath = join(runtimeDir, `${baseName}-wal`);
    const epochPrefix = `${baseName}-wal-epoch-`;
    const archivedEpochs = readdirSync(runtimeDir)
      .filter(entry => entry.startsWith(epochPrefix))
      .map(entry => {
        const match = /^(\d+)-(\d+)$/.exec(entry.slice(epochPrefix.length));
        return match ? { entry, startHeight: Number(match[1]), endHeight: Number(match[2]) } : null;
      })
      .filter((item): item is { entry: string; startHeight: number; endHeight: number } => item !== null)
      .sort((a, b) => b.endHeight - a.endHeight);
    const latestEpoch = archivedEpochs[0];
    if (!latestEpoch) {
      throw new Error(`LOCAL_PROD_SMOKE_STORAGE_ROTATION_MISSING:${runtime}:${join(runtimeDir, epochPrefix)}`);
    }
    const archivePath = join(runtimeDir, latestEpoch.entry);
    const [current, wal, previous] = await Promise.all([
      readClosedStorageHead(currentPath),
      readClosedStorageHead(walPath),
      readClosedStorageHead(archivePath),
    ]);
    if (
      current.epochMaxBytes !== expectedEpochMaxBytes ||
      wal.epochMaxBytes !== expectedEpochMaxBytes ||
      previous.epochMaxBytes !== expectedEpochMaxBytes
    ) {
      throw new Error(
        `LOCAL_PROD_SMOKE_STORAGE_EPOCH_CONFIG_DRIFT:${runtime}:` +
        `expected=${expectedEpochMaxBytes}:current=${current.epochMaxBytes}:wal=${wal.epochMaxBytes}:archived=${previous.epochMaxBytes}`,
      );
    }
    if (
      previous.latestHeight !== latestEpoch.endHeight ||
      current.latestHeight !== wal.latestHeight ||
      current.latestHeight <= latestEpoch.endHeight
    ) {
      throw new Error(
        `LOCAL_PROD_SMOKE_STORAGE_POST_ROTATION_FRAME_MISSING:${runtime}:` +
        `current=${current.latestHeight}:wal=${wal.latestHeight}:archivedHead=${previous.latestHeight}:archivedEnd=${latestEpoch.endHeight}`,
      );
    }
    evidence.push({
      runtime,
      currentHeight: current.latestHeight,
      previousHeight: latestEpoch.endHeight,
      latestSnapshotHeight: current.latestSnapshotHeight,
      epochMaxBytes: current.epochMaxBytes,
    });
  }
  return evidence;
};

const commitPostRotationProofFrames = async (): Promise<void> => {
  // Rotation deliberately saturates the storage worker while its new epoch is
  // published. A normal control request uses 5s, but the proof frame must be
  // allowed to wait for that bounded durability barrier; timing out first
  // would report a red gate after the system and rotation were already green.
  const proofRequestTimeoutMs = 30_000;
  const proofObservationTimeoutMs = 60_000;
  const manifestPath = join(workDir, 'prod-mesh', 'runtime-import-manifest.json');
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    manifest?: {
      entries?: Array<{ access?: string; label?: string; token?: string; wsUrl?: string }>;
    };
  };
  const entries = parsed.manifest?.entries ?? [];
  await Promise.all((['H1', 'H2', 'H3', 'MM'] as const).map(async (label) => {
    const entry = entries.find(candidate =>
      candidate.label === label &&
      candidate.access === 'admin' &&
      typeof candidate.token === 'string' &&
      typeof candidate.wsUrl === 'string'
    );
    if (!entry?.token || !entry.wsUrl) {
      throw new Error(`LOCAL_PROD_SMOKE_EPOCH_ADMIN_RUNTIME_MISSING:${label}`);
    }
    const adapter = new RemoteRuntimeAdapter();
    try {
      await adapter.connect({
        mode: 'remote',
        wsUrl: entry.wsUrl,
        authKey: entry.token,
        requestTimeoutMs: proofRequestTimeoutMs,
      });
      const commandSequence = adapter.nextCommandSequence;
      if (!commandSequence) {
        throw new Error(`LOCAL_PROD_SMOKE_EPOCH_COMMAND_FRONTIER_MISSING:${label}`);
      }
      // The first marker may itself be the byte-threshold rotation frame. The
      // second must therefore commit through the newly published live handle.
      for (let proofIndex = 0; proofIndex < 2; proofIndex++) {
        const sequence = commandSequence + proofIndex;
        const commandId = `epoch-rotation-proof-${label.toLowerCase()}-${proofIndex + 1}`;
        const deadline = Date.now() + proofObservationTimeoutMs;
        let result = await adapter.send(
          { runtimeTxs: [], entityInputs: [] },
          { commandId, commandSequence: sequence },
        );
        while (result.status !== 'observed' && Date.now() < deadline) {
          // The production admin lane intentionally replenishes five sends per
          // second. Poll below that rate instead of weakening the real limiter.
          await sleep(250);
          result = await adapter.send(
            { runtimeTxs: [], entityInputs: [] },
            { commandId, commandSequence: sequence },
          );
        }
        if (result.status !== 'observed') {
          throw new Error(
            `LOCAL_PROD_SMOKE_EPOCH_PROOF_FRAME_NOT_OBSERVED:` +
            `${label}:proof=${proofIndex + 1}:height=${result.height}`,
          );
        }
      }
    } finally {
      adapter.disconnect();
    }
  }));
  recordStage('storage-epoch:post-rotation-wal-committed');
};

const copySnapshotTemplate = (sourceDir: string, targetDir: string): void => {
  const requiredEntries = [
    'anvil-state.json',
    'anvil2-state.json',
    'secrets',
    'prod-main',
    'prod-mesh',
  ] as const;
  for (const entry of requiredEntries) {
    const source = join(sourceDir, entry);
    if (!existsSync(source)) {
      throw new Error(`LOCAL_PROD_SMOKE_TEMPLATE_ENTRY_MISSING:${source}`);
    }
    cpSync(source, join(targetDir, entry), { recursive: true, force: true });
  }
};

const performStopManaged = async (): Promise<void> => {
  // Mark intentional cleanup so induced child exits never overwrite the original root cause.
  emitDebugEvent('cleanup', { stage: 'stop-managed', intentional: true });
  const drivers = [...activeLoadDrivers].map(proc => ({ name: 'hlt-clients', proc }));
  await Promise.all([...children, ...drivers].reverse().map(({ name, proc }) => (
    proc.pid
      ? stopProcessGroup({
        pid: proc.pid,
        termTimeoutMs: 2_000,
        killTimeoutMs: 2_000,
        timeoutError: `LOCAL_PROD_SMOKE_GROUP_EXIT_TIMEOUT:name=${name}:pid=${proc.pid}`,
      })
      : Promise.resolve()
  )));
};

let stopManagedPromise: Promise<void> | null = null;
const stopManaged = (): Promise<void> => {
  stopManagedPromise ??= performStopManaged();
  return stopManagedPromise;
};

let shutdownSignal: NodeJS.Signals | null = null;
const handleShutdownSignal = (signal: NodeJS.Signals): void => {
  if (shutdownSignal) return;
  shutdownSignal = signal;
  void stopManaged()
    .then(() => process.exit(signal === 'SIGINT' ? 130 : 143))
    .catch(error => {
      console.error(`[local-prod-smoke] signal cleanup failed signal=${signal}`, error);
      process.exit(1);
    });
};
const handleSigint = (): void => handleShutdownSignal('SIGINT');
const handleSigterm = (): void => handleShutdownSignal('SIGTERM');
process.on('SIGINT', handleSigint);
process.on('SIGTERM', handleSigterm);

const rpcChainId = async (port: number): Promise<string> => {
  const response = await fetch(`http://127.0.0.1:${port}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  });
  if (!response.ok) throw new Error(`RPC_HTTP_${response.status}`);
  const payload = await response.json() as { result?: unknown };
  return String(payload.result || '');
};

const waitForRpc = async (port: number, expectedChainId: string, label: string): Promise<void> => {
  const deadline = Date.now() + 45_000;
  let last = '';
  while (Date.now() < deadline) {
    assertManagedRunning(port === rpcPort ? 'anvil' : 'anvil2');
    try {
      last = await rpcChainId(port);
      if (last === expectedChainId) {
        console.log(`[local-prod-smoke] ${label} chainId=${expectedChainId}`);
        recordStageOnce(`rpc:${label.toLowerCase()}-ready`, { port, chainId: expectedChainId });
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('LOCAL_PROD_SMOKE_STAGE_BUDGET_EXCEEDED')) {
        throw error;
      }
      last = message;
    }
    assertNoFatalChildLogs(`rpc:${label.toLowerCase()}`);
    await sleep(healthPollIntervalMs);
  }
  throw new Error(`${label} RPC not ready on :${port}; last=${last}`);
};

const fetchJsonWithCurl = <T>(url: string, maxMs: number, label: string): T => {
  const startedAt = Date.now();
  const maxTimeSeconds = (Math.max(250, maxMs) / 1000).toFixed(3);
  const result = spawnSync('curl', ['-sS', '--max-time', maxTimeSeconds, url], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: Math.max(1000, maxMs + 500),
  });
  const elapsedMs = Date.now() - startedAt;
  if (result.error) {
    throw new Error(`${label}_UNRESPONSIVE elapsedMs=${elapsedMs} maxMs=${maxMs} error=${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim();
    throw new Error(`${label}_UNRESPONSIVE elapsedMs=${elapsedMs} maxMs=${maxMs} status=${String(result.status)} stderr=${stderr}`);
  }
  try {
    return JSON.parse(String(result.stdout || '')) as T;
  } catch (error) {
    throw new Error(
      `${label}_JSON_INVALID elapsedMs=${elapsedMs} maxMs=${maxMs} error=${
        error instanceof Error ? error.message : String(error)
      } body=${String(result.stdout || '').slice(0, 500)}`,
    );
  }
};

const fetchHealth = async (): Promise<HealthPayload> => {
  const startedAt = Date.now();
  try {
    const payload = fetchJsonWithCurl<HealthPayload>(
      `http://127.0.0.1:${apiPort}/api/health`,
      healthPollMaxMs,
      'HEALTH_POLL',
    );
    const elapsedMs = Date.now() - startedAt;
    emitDebugEvent('health-poll', { stage: 'health-poll', elapsedMs, ok: true });
    return payload;
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    throw new Error(
      `LOCAL_PROD_SMOKE_HEALTH_POLL_FAILED elapsedMs=${elapsedMs} maxMs=${healthPollMaxMs} error=${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
};

const verifyLocalGrowth = async (): Promise<void> => {
  type Info = Awaited<ReturnType<typeof startLocalGrowth>>['info'];
  const { localGrowth } = fetchJsonWithCurl<{ localGrowth?: Info }>(
    `http://127.0.0.1:${apiPort}/api/info`, healthPollMaxMs, 'GROWTH_INFO',
  );
  if (!localGrowth?.sharedOperator) throw new Error('LOCAL_GROWTH_INFO_MISSING');
  const { hubs, makers, towers } = localGrowth;
  const hubNames = new Set(hubs.map(hub => hub.name));
  const producers = new Set(makers.map(maker => maker.producerId));
  const complete = ([1, 2, 3] as const).every(n => hubNames.has(`H${n}`) && producers.has(`MM${n}`));
  if (!complete || new Set(makers.map(m => m.signerId)).size !== makers.length)
    throw new Error('LOCAL_GROWTH_ROLES_MISSING');
  if (towers.length !== 3 || new Set(towers.map(t => t.signerAddress)).size !== 3)
    throw new Error('LOCAL_GROWTH_TOWERS_MISSING');
  for (const { url, towerId, signerAddress } of towers) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('LOCAL_GROWTH_TOWER_URL_INVALID');
    const status = fetchJsonWithCurl<Record<string, unknown>>(`${url}/api/tower/healthz`, healthPollMaxMs, 'GROWTH_TOWER');
    if (status['ok'] !== true || status['towerId'] !== towerId || status['signerAddress'] !== signerAddress)
      throw new Error(`LOCAL_GROWTH_TOWER_UNAVAILABLE:${towerId}`);
  }
  // Reconstruct the mesh from the relay's actual signed rows, independently
  // of health and of the directory's recommendation flags.
  const primary = hubs.filter(hub => hub.chainId === 31_337);
  const profiles = await Promise.all(primary.map(async hub => {
    const { profile } = fetchJsonWithCurl<{ profile: unknown }>(
      `http://127.0.0.1:${apiPort}/api/gossip/profile?entityId=${hub.entityId}`, healthPollMaxMs, 'GROWTH_PROFILE',
    );
    const parsed = parseProfile(profile);
    if (parsed.entityId !== hub.entityId || !(await verifyProfileSignature(parsed)).valid)
      throw new Error(`LOCAL_GROWTH_PROFILE_INVALID:${hub.name}`);
    return parsed;
  }));
  const own = new Set(primary.map(h => h.entityId));
  const mesh = hubReach(profiles, own, HUB_MESH_TOKEN_ID, own);
  if (mesh.size !== 3 || [...mesh.values()].some(h => h.peers !== 2 || h.outCapacity <= 0n))
    throw new Error('LOCAL_GROWTH_MUTUAL_LINKS_MISSING');
  recordStage('growth:ready', { ...localGrowth, verifiedDirectedLinks: [...mesh.values()].reduce((n, h) => n + h.peers, 0) });
};

const directMarketMakerHealthPhases = new Set([
  'bootstrap-same-chain',
  'bootstrap-cross',
  'offers-ready',
  'bootstrap-degraded',
]);

const shouldFetchMarketMakerHealth = (health: HealthPayload): boolean =>
  directMarketMakerHealthPhases.has(String(health.marketMaker?.startupPhase || ''));

type MarketMakerHealthProbe = {
  payload: MarketMakerDirectHealthPayload | null;
  transientError: string | null;
};

const fetchMarketMakerHealthProbe = (health: HealthPayload): MarketMakerHealthProbe => {
  if (!shouldFetchMarketMakerHealth(health)) {
    emitDebugEvent('mm-health-poll', {
      stage: 'mm-health-poll',
      ok: false,
      skipped: true,
      startupPhase: health.marketMaker?.startupPhase ?? null,
    });
    return { payload: null, transientError: null };
  }
  const startedAt = Date.now();
  try {
    const payload = fetchJsonWithCurl<MarketMakerDirectHealthPayload>(
      `http://127.0.0.1:${marketMakerApiPort}/api/health`,
      marketMakerHealthPollMaxMs,
      'MM_HEALTH',
    );
    emitDebugEvent('mm-health-poll', {
      stage: 'mm-health-poll',
      durationMs: Date.now() - startedAt,
      ok: true,
    });
    return { payload, transientError: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitDebugEvent('mm-health-poll', {
      stage: 'mm-health-poll',
      durationMs: Date.now() - startedAt,
      ok: false,
      transient: true,
      error: message,
    });
    return { payload: null, transientError: message };
  }
};

const fetchMarketMakerHealth = (health: HealthPayload): MarketMakerDirectHealthPayload | null => {
  const probe = fetchMarketMakerHealthProbe(health);
  const message = probe.transientError;
  if (message !== null) {
    throw new Error(`LOCAL_PROD_SMOKE_MM_HEALTH_FAILED error=${message}`);
  }
  return probe.payload;
};

const assertMarketMakerInfoResponsive = async (): Promise<MarketMakerInfoPayload> => {
  const startedAt = Date.now();
  try {
    const payload = fetchJsonWithCurl<MarketMakerInfoPayload>(
      `http://127.0.0.1:${marketMakerApiPort}/api/info`,
      marketMakerInfoLatencyMaxMs,
      'MM_INFO',
    );
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs > marketMakerInfoLatencyMaxMs) {
      throw new Error(`MM_INFO_SLOW elapsedMs=${elapsedMs} maxMs=${marketMakerInfoLatencyMaxMs}`);
    }
    return payload;
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`MM_INFO_UNRESPONSIVE elapsedMs=${elapsedMs} maxMs=${marketMakerInfoLatencyMaxMs} error=${message}`);
  }
};

const assertNoMarketMakerBootstrapBacklog = (payload: MarketMakerInfoPayload): void => {
  const runtimeTxs = Number(payload.runtimeBacklog?.runtimeTxs ?? 0);
  const entityInputs = Number(payload.runtimeBacklog?.entityInputs ?? 0);
  if (runtimeTxs !== 0 || entityInputs !== 0) {
    throw new Error(
      `LOCAL_PROD_SMOKE_POST_BOOTSTRAP_BACKLOG runtimeTxs=${runtimeTxs} entityInputs=${entityInputs}`,
    );
  }
};

const marketMakerSameChainReady = (health: HealthPayload): boolean => {
  const hubs = health.marketMaker?.hubs ?? [];
  const expectedOffersPerHub = Number(health.marketMaker?.expectedOffersPerHub || 0);
  return health.marketMaker?.startupPhase === 'offers-ready' &&
    expectedOffersPerHub > 0 &&
    hubs.length >= (hltH1Only ? 1 : 3) &&
    hubs.every(hub =>
      hub.ready === true &&
      hub.depthReady === true &&
      Number(hub.offers || 0) >= expectedOffersPerHub &&
      (hub.blockers ?? []).length === 0 &&
      (hub.pairs ?? []).every(pair =>
        pair.ready === true &&
        pair.depthReady === true &&
        Number(pair.offers || 0) >= Number(pair.expectedOffers || 1)
      )
    );
};

/**
 * With `XLN_MM_CROSS_J=0` the market maker plans no cross routes at all, so
 * readiness is the same-jurisdiction book plus a cross section that reports
 * itself not applicable. Every other run keeps the strict contract: routes
 * must exist and be fully deep.
 */
const crossJurisdictionExpected = readBooleanEnv('XLN_MM_CROSS_J', true);

const marketMakerFullDepthReady = (health: HealthPayload): boolean => {
  const routes = health.marketMaker?.cross?.routes ?? [];
  const expectedRoutes = Number(health.marketMaker?.cross?.expectedRoutes || 0);
  if (!crossJurisdictionExpected) {
    return health.marketMaker?.ok === true &&
      marketMakerSameChainReady(health) &&
      health.marketMaker?.cross?.ok === true &&
      expectedRoutes === 0;
  }
  return health.marketMaker?.ok === true &&
    marketMakerSameChainReady(health) &&
    expectedRoutes > 0 &&
    health.marketMaker?.cross?.ok === true &&
    routes.length >= expectedRoutes &&
    routes.every(route =>
      route.ready === true &&
      route.depthReady === true &&
      Number(route.offers || 0) > 0 &&
      (route.blockers ?? []).length === 0 &&
      (route.pairs ?? []).every(pair =>
        pair.ready === true &&
        pair.depthReady === true &&
        Number(pair.offers || 0) >= Number(pair.expectedOffers || 1)
      )
    );
};

const marketMakerDepthReadyForSmoke = (health: HealthPayload): boolean =>
  marketMakerFullDepthReady(health);

const healthReady = (health: HealthPayload): boolean => {
  if (hltH1Only) {
    const h1Ready = health.coreOk === true &&
      health.systemOk === true &&
      Number(health.hubs?.length || 0) === 1 &&
      health.system?.relay === true &&
      health.hubMesh?.ok === true &&
      health.bootstrapReserves?.ok === true;
    // Payment needs only H1. Same-chain and mixed workloads consume the real
    // market-maker ask, so their economic gate must not open before MM depth.
    return h1Ready && (hltWorkloadMode === 'payments' || (
      marketMakerDepthReadyForSmoke(health) && Boolean(health.marketMaker?.entityId)
    ));
  }
  return health.coreOk === true &&
    health.systemOk === true &&
    Number(health.hubs?.length || 0) >= 3 &&
    health.system?.relay === true &&
    health.hubMesh?.ok === true &&
    marketMakerDepthReadyForSmoke(health) &&
    Boolean(health.marketMaker?.entityId) &&
    health.custody?.ok === true &&
    health.bootstrapReserves?.ok === true;
};

const summarizeBlockers = (blockers: unknown[] | undefined): unknown[] =>
  (blockers ?? []).slice(0, 3);

const summarizeHealth = (health: HealthPayload): Record<string, unknown> => ({
  coreOk: health.coreOk ?? null,
  systemOk: health.systemOk ?? null,
  hubs: health.hubs?.length ?? 0,
  quiescence: {
    hubs: health.hubs?.map(hub => hub.quiescence ?? null) ?? [],
    marketMaker: health.marketMaker?.quiescence ?? null,
  },
  relay: health.system?.relay ?? null,
  hubMesh: health.hubMesh?.ok ?? null,
  directOpen: health.hubMesh?.direct?.openLinkCount ?? null,
  marketMaker: {
    ok: health.marketMaker?.ok ?? null,
    entity: Boolean(health.marketMaker?.entityId),
    expectedOffersPerHub: health.marketMaker?.expectedOffersPerHub ?? null,
    offers: health.marketMaker?.hubs?.map(hub => hub.offers ?? 0) ?? [],
    depthReady: health.marketMaker?.hubs?.map(hub => hub.depthReady === true) ?? [],
    blockers: health.marketMaker?.hubs?.map(hub => hub.blockers?.length ?? 0) ?? [],
    blockerDetails: health.marketMaker?.hubs?.map(hub => summarizeBlockers(hub.blockers)) ?? [],
    cross: {
      ok: health.marketMaker?.cross?.ok ?? null,
      expectedRoutes: health.marketMaker?.cross?.expectedRoutes ?? null,
      depthReady: health.marketMaker?.cross?.routes?.map(route => route.depthReady === true) ?? [],
      blockers: health.marketMaker?.cross?.routes?.map(route => route.blockers?.length ?? 0) ?? [],
      blockerDetails: health.marketMaker?.cross?.routes?.map(route => summarizeBlockers(route.blockers)) ?? [],
    },
    startupPhase: health.marketMaker?.startupPhase ?? null,
  },
  custody: health.custody?.ok ?? null,
  bootstrapReserves: health.bootstrapReserves?.ok ?? null,
  degraded: health.degraded ?? [],
  reset: {
    inProgress: health.reset?.inProgress ?? null,
    completed: Boolean(health.reset?.completedAt),
    lastError: health.reset?.lastError ?? null,
  },
});

const healthWithDirectMarketMaker = (
  health: HealthPayload,
  directHealth: MarketMakerDirectHealthPayload | null,
): HealthPayload => {
  if (!directHealth?.marketMaker) return health;
  return {
    ...health,
    ...(directHealth.bootstrap ?? health.bootstrap
      ? { bootstrap: directHealth.bootstrap ?? health.bootstrap }
      : {}),
    marketMaker: {
      ...directHealth.marketMaker,
      startupPhase:
        directHealth.startupPhase ??
        directHealth.marketMaker.startupPhase ??
        health.marketMaker?.startupPhase ??
        null,
    },
  };
};

const stageElapsed = (stage: string): number | null =>
  stages.find(entry => entry.stage === stage)?.elapsedMs ?? null;

const requireStageBudget = (
  stage: string,
  elapsedMs: number,
  maxMs: number,
  snapshot: unknown,
): void => {
  if (!enforceStageBudgets || elapsedMs <= maxMs) return;
  emitDebugEvent('stage-budget-exceeded', {
    stage,
    elapsedMs,
    maxMs,
    snapshot,
  });
  fatalStageBudgetError =
    `LOCAL_PROD_SMOKE_STAGE_BUDGET_EXCEEDED stage=${stage} elapsedMs=${elapsedMs} maxMs=${maxMs} ` +
    `events=${eventsJsonlPath} snapshot=${JSON.stringify(snapshot)}`;
  throw new Error(fatalStageBudgetError);
};

/** Strict hub-mesh budget from H1 spawn to the first orchestrator-health observation of a ready mesh. */
const enforceHubMeshStageBudget = (health: HealthPayload, snapshot: Record<string, unknown>): void => {
  if (!enforceStageBudgets) return;
  const hubMeshReadyAt = stageElapsed('hubMesh:ready');
  const spawnH1StartedAt = health.timings?.reset_spawn_h1?.startedAt;
  const hubMeshBudgetElapsedMs = getHubMeshBudgetElapsedMs({
    nowMs: Date.now(),
    resetStartedAt: health.reset?.startedAt,
    spawnH1StartedAt,
    readyAt: hubMeshReadyAt === null ? null : smokeStartedAt + hubMeshReadyAt,
  });
  if (hubMeshBudgetElapsedMs === null || typeof spawnH1StartedAt !== 'number') return;
  requireStageBudget('hubMesh', hubMeshBudgetElapsedMs, stageBudgetsMs.hubMesh, {
    ...snapshot,
    hubMeshPhases: hubMeshPhaseOffsets(spawnH1StartedAt, health.timings),
  });
};

const enforceBootstrapStageBudgets = (health: HealthPayload, snapshot: Record<string, unknown>): void => {
  if (!enforceStageBudgets) return;
  const nowElapsedMs = Date.now() - smokeStartedAt;
  enforceHubMeshStageBudget(health, snapshot);

  const sameStartedAt = stageElapsed('marketMaker:bootstrap-same-chain');
  const crossStartedAt = stageElapsed('marketMaker:bootstrap-cross');
  const crossReadyAt = stageElapsed('marketMaker:cross-ready');
  const phase = String(health.marketMaker?.startupPhase || '');
  if (sameStartedAt !== null && crossStartedAt === null && phase === 'bootstrap-same-chain') {
    requireStageBudget('marketMaker:same-chain', nowElapsedMs - sameStartedAt, stageBudgetsMs.sameChain, snapshot);
  }
  if (sameStartedAt !== null && crossStartedAt !== null) {
    requireStageBudget('marketMaker:same-chain', crossStartedAt - sameStartedAt, stageBudgetsMs.sameChain, snapshot);
  }
  if (crossStartedAt !== null && crossReadyAt === null) {
    requireStageBudget('marketMaker:cross', nowElapsedMs - crossStartedAt, stageBudgetsMs.cross, snapshot);
  }
  if (crossStartedAt !== null && crossReadyAt !== null) {
    requireStageBudget('marketMaker:cross', crossReadyAt - crossStartedAt, stageBudgetsMs.cross, snapshot);
  }
};

const waitForHealth = async (): Promise<HealthPayload> => {
  const deadline = Date.now() + 420_000;
  let last: unknown = null;
  let iteration = 0;
  let lastMarketMakerPhase: string | null = null;
  let causalProgress: CausalProgressState | null = null;
  while (Date.now() < deadline) {
    assertManagedRunning('server');
    assertNoFatalChildLogs('health-poll');
    try {
      const health = await fetchHealth();
      const marketMakerProbe = fetchMarketMakerHealthProbe(health);
      const directMarketMakerHealth = marketMakerProbe.payload;
      const stageHealth = healthWithDirectMarketMaker(health, directMarketMakerHealth);
      const resetError = String(stageHealth.reset?.lastError || '').trim();
      if (resetError) {
        throw new Error(`LOCAL_PROD_SMOKE_RESET_FAILED:${resetError}`);
      }
      last = summarizeHealth(stageHealth);
      emitDebugEvent('health-snapshot', { stage: 'health-poll', snapshot: last });
      const nowMs = Date.now();
      causalProgress = trackCausalProgress(causalProgress, JSON.stringify(last), nowMs);
      // Orchestrator-attested stages and the hub-mesh budget never wait for the market-maker probe.
      for (const stage of orchestratorReadyStages(health)) recordStageOnce(stage, last);
      if (marketMakerProbe.transientError !== null) {
        enforceHubMeshStageBudget(stageHealth, last as Record<string, unknown>);
        // Stale MM view: never counts as ready and never advances stages.
        // Continue only while the rest of bootstrap still shows causal progress.
        const decision = evaluateMmHealthProbeFailure({
          nowMs,
          lastProgressAtMs: causalProgress.lastProgressAtMs,
          noProgressFatalMs: bootstrapNoProgressFatalMs,
        });
        emitDebugEvent('mm-health-transient', {
          stage: 'health-poll',
          action: decision.action,
          msSinceProgress: decision.msSinceProgress,
          noProgressFatalMs: bootstrapNoProgressFatalMs,
          error: marketMakerProbe.transientError,
        });
        console.warn(
          `[local-prod-smoke] WARN mm-health transient failure action=${decision.action} ` +
          `msSinceProgress=${decision.msSinceProgress} error=${marketMakerProbe.transientError}`,
        );
        if (decision.action === 'fatal') {
          throw new Error(
            `LOCAL_PROD_SMOKE_MM_HEALTH_FAILED msSinceProgress=${decision.msSinceProgress} ` +
            `noProgressFatalMs=${bootstrapNoProgressFatalMs} error=${marketMakerProbe.transientError}`,
          );
        }
      } else {
        const msSinceProgress = nowMs - causalProgress.lastProgressAtMs;
        if (msSinceProgress > bootstrapNoProgressFatalMs) {
          // Ordinary health/info are cached. Sample the operator's live read once after the watchdog expires.
          let live: MarketMakerStallInfo | null = null;
          try {
            live = fetchJsonWithCurl<MarketMakerStallInfo>(
              `http://127.0.0.1:${marketMakerApiPort}/api/info?crossDebug=1`, healthPollMaxMs, 'MM_STALL',
            );
          } catch {
            // Preserve the original failure if the worker cannot answer.
          }
          const evidence = formatMarketMakerStall(stageHealth.marketMaker, live);
          const summary = process.env['GITHUB_STEP_SUMMARY'];
          if (summary) {
            try {
              appendFileSync(summary, `\nProduction stand stalled after ${msSinceProgress} ms.\n\n\`${evidence}\`\n`);
            } catch {
              // The thrown error also carries the measurements when no summary can be written.
            }
          }
          throw new Error(
            `LOCAL_PROD_SMOKE_NO_CAUSAL_PROGRESS msSinceProgress=${msSinceProgress} ` +
            `noProgressFatalMs=${bootstrapNoProgressFatalMs} ${evidence} last=${safeStringify(last)}`,
          );
        }
        const marketMakerPhase = String(stageHealth.marketMaker?.startupPhase || '');
        if (marketMakerPhase && marketMakerPhase !== lastMarketMakerPhase) {
          lastMarketMakerPhase = marketMakerPhase;
          recordStage(`marketMaker:${marketMakerPhase}`, last);
        }
        if (
          stageHealth.marketMaker?.cross?.ok === true &&
          Number(stageHealth.marketMaker?.cross?.expectedRoutes || 0) > 0
        ) {
          recordStageOnce('marketMaker:cross-ready', last);
        }
        if (stageHealth.marketMaker?.ok === true) recordStageOnce('marketMaker:ready', last);
        enforceBootstrapStageBudgets(stageHealth, last as Record<string, unknown>);
        if (iteration % 10 === 0 || healthReady(stageHealth)) {
          console.log(`[local-prod-smoke] health ${JSON.stringify(last)}`);
        }
        if (healthReady(stageHealth)) {
          recordStageOnce('system:ready', last);
          return stageHealth;
        }
      }
    } catch (error) {
      if (fatalStageBudgetError) throw new Error(fatalStageBudgetError);
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('LOCAL_PROD_SMOKE_STAGE_BUDGET_EXCEEDED')) throw error;
      if (message.includes('LOCAL_PROD_SMOKE_FATAL_LOG')) throw error;
      if (message.includes('LOCAL_PROD_SMOKE_MM_HEALTH_FAILED')) throw error;
      if (message.includes('LOCAL_PROD_SMOKE_NO_CAUSAL_PROGRESS')) throw error;
      if (message.includes('LOCAL_PROD_SMOKE_RESET_FAILED')) throw error;
      last = message;
    }
    iteration += 1;
    await sleep(healthPollIntervalMs);
  }
  throw new Error(`LOCAL_PROD_SMOKE_HEALTH_TIMEOUT last=${JSON.stringify(last)}`);
};

/** Generator half: the stack's ports arrive through a tunnel, its WAL and verdict stay over there. */
const runRemoteGenerator = async (stack: NonNullable<typeof remoteStack>): Promise<void> => {
  // Only the TypeScript payments workload measures its hub where the hub lives.
  if (
    process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE'] !== '1'
    || hltWorkloadMode !== 'payments'
    || process.env['XLN_HLT_ENGINE'] === 'rust'
  ) {
    throw new Error(`LOCAL_PROD_SMOKE_REMOTE_STACK_WORKLOAD_UNSUPPORTED:${hltWorkloadMode || 'none'}`);
  }
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
  resetOwnedLocalRunRoot(workDir, repoRoot, 'local-prod-smoke');
  let tunnel: Awaited<ReturnType<typeof openRemoteStackTunnel>> | null = null;
  // The first failure is the run's result; whatever closing down adds to it is only logged.
  const failures: unknown[] = [];
  try {
    // The stack waits as long as this generator may take.
    startRemoteStack(stack, portBase, commit, {
      ...process.env,
      XLN_LOCAL_PROD_SMOKE_EXTERNAL_LOAD_WAIT_MS: String(externalLoadWaitMs),
    });
    recordStage('remote-stack:started', { portBase, stackWorkDir: stack.workDir, commit });
    await awaitRemoteStackReady(stack, portBase, 300_000);
    copyRemoteStackFiles(stack, workDir);
    tunnel = await openRemoteStackTunnel(stack, [
      rpcPort,
      rpc2Port,
      apiPort,
      ...Array.from({ length: HUB_COUNT + 1 }, (_unused, index) => nodePortBase + index),
    ]);
    recordStage('remote-stack:attached', { portBase });
    // The workload measures the hub WAL where it lives.
    inheritedProcessEnv[HLT_STACK_DIR_ENV] = stack.workDir;
    await runProductionSwapLoadSmoke();
  } catch (cause) {
    failures.push(cause);
  }
  try {
    await tunnel?.close();
  } catch (cause) {
    failures.push(cause);
  }
  // Without a verdict the stack would hold its machine until its own timeout.
  try {
    reportRemoteLoadDone(stack, failures.length === 0);
  } catch (cause) {
    failures.push(cause);
  }
  for (const later of failures.slice(1)) {
    console.error(`[local-prod-smoke] while closing the remote run: ${later instanceof Error ? later.message : String(later)}`);
  }
  if (failures.length > 0) throw failures[0];
  console.log('[local-prod-smoke] green remote-generator');
};

const main = async (): Promise<void> => {
  if (remoteStack) {
    await runRemoteGenerator(remoteStack);
    return;
  }
  await assertPortsFree([
    rpcPort,
    rpc2Port,
    apiPort,
    custodyPort,
    custodyDaemonPort,
    ...Array.from({ length: HUB_COUNT + 2 }, (_unused, index) => nodePortBase + index),
  ]);
  resetOwnedLocalRunRoot(workDir, repoRoot, 'local-prod-smoke');

  console.log(`[local-prod-smoke] workDir=${workDir} portBase=${portBase}`);
  recordStage('smoke:start', { workDir, portBase, strictBudgets: enforceStageBudgets, stageBudgetsMs, healthPollIntervalMs });
  if (useSnapshotTemplate) {
    copySnapshotTemplate(templateDir, workDir);
    recordStage('snapshot:copied', { templateDir, workDir });
  } else {
    const resetMarker = join(workDir, 'core', '.mesh-reset-once');
    mkdirSync(join(workDir, 'core'), { recursive: true });
    writeFileSync(resetMarker, 'local-prod-smoke fresh bootstrap\n');
    recordStage('reset:armed', { resetMarker });
  }
  const explicitMeshRootSeed = String(process.env['XLN_MESH_ROOT_SEED'] ?? '').trim();
  if (explicitMeshRootSeed) {
    const seedPath = join(workDir, 'secrets', 'mesh-root.seed');
    mkdirSync(dirname(seedPath), { recursive: true });
    writeFileSync(seedPath, `${explicitMeshRootSeed}\n`, { mode: 0o600 });
  }
  const genesisEnv = process.env['ANVIL_GENESIS_TIMESTAMP']
    ? { ANVIL_GENESIS_TIMESTAMP: process.env['ANVIL_GENESIS_TIMESTAMP'] }
    : {};
  startManaged('anvil', 'scripts/operations/start-anvil.sh', useSnapshotTemplate ? [] : ['--reset'], {
    XLN_PORT_BASE: String(portBase),
    ...genesisEnv,
    ANVIL_STATE: join(workDir, 'anvil-state.json'),
    ANVIL_LOG: join(workDir, 'anvil.log'),
    ANVIL_TMPDIR: join(workDir, 'anvil-tmp'),
  });
  await waitForRpc(rpcPort, '0x7a69', 'Testnet');

  // Anvil persists state through a process-global Foundry temp directory.
  // Starting two stateful chains concurrently can collide on the same
  // timestamp-derived temp path and kill both before either binds its port.
  startManaged('anvil2', 'scripts/operations/start-anvil2.sh', useSnapshotTemplate ? [] : ['--reset'], {
    XLN_PORT_BASE: String(portBase),
    ...genesisEnv,
    ANVIL2_STATE: join(workDir, 'anvil2-state.json'),
    ANVIL2_LOG: join(workDir, 'anvil2.log'),
    ANVIL_TMPDIR: join(workDir, 'anvil2-tmp'),
  });
  await waitForRpc(rpc2Port, '0x7a6a', 'Tron');

  const walletTests = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_TESTS'];
  const localBridge = walletTests?.split(',').some(file => file === 'e2e-bridge-shop.spec.ts' || file === 'e2e-bridge-login.spec.ts');
  const growth = readBooleanEnv('XLN_LOCAL_PROD_SMOKE_GROWTH', false);
  const serverArgs = growth ? ['--local-growth'] : localBridge ? ['--local-bridge'] : [];
  startManaged('server', 'scripts/operations/start-server.sh', serverArgs, {
    // The HLT driver selects a Hub process. The supervisor, MM and load users
    // continue to execute their own TS accounts with no native authority flags.
    ...(process.env['XLN_HLT_ENGINE'] === 'rust' ? { XLN_HLT_ENGINE: 'ts', XLN_HLT_NATIVE_H1: '1' } : {}),
    XLN_WATCHTOWER_PROXY_PORTS: String(rpcPort + 3),
    ...buildInheritedLocalTestLeaseEnv(localTestLease, repoRoot),
    // Perf-diagnostics passthrough: explicit allowlist only, so a polluted
    // parent environment cannot silently change hub behavior between runs.
    ...PROFILING_ENV_KEYS.reduce<Record<string, string>>((forward, name) => {
      const value = process.env[name];
      return value === undefined ? forward : { ...forward, [name]: value };
    }, {}),
    // Per-hub engine flags (e.g. XLN_HUB_ENGINE_ARGS_H1="--cpu-prof --cpu-prof-dir=...")
    // forward the operator's profiler choice to the hub child unchanged.
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.startsWith('XLN_HUB_ENGINE_ARGS_')),
    ),
    // Per-hub Rust account authority (XLN_HUB_RSCORE_AUTHORITY_H1=1).
    ...Object.fromEntries(
      Object.entries(inheritedProcessEnv)
        .filter(([name]) => name.startsWith('XLN_HUB_RSCORE_AUTHORITY_'))
        .map(([name, value]) => [name, String(value)]),
    ),
    XLN_PORT_BASE: String(portBase),
    XLN_SERVER_PORT: String(apiPort),
    XLN_RDB_ROOT: workDir,
    XLN_JDB_ROOT: join(workDir, 'jdb'),
    ANVIL_TMPDIR: join(workDir, 'server-anvil-tmp'),
    XLN_DB_PATH: join(workDir, 'prod-main'),
    XLN_JURISDICTIONS_PATH: join(workDir, 'prod-main', 'jurisdictions.json'),
    XLN_MESH_DB_ROOT: join(workDir, 'prod-mesh'),
    XLN_MESH_API_PORT_BASE: String(nodePortBase),
    XLN_MESH_PUBLIC_PORT_BASE: String(nodePortBase),
    XLN_MESH_CUSTODY_PORT: String(custodyPort),
    XLN_MESH_CUSTODY_DAEMON_PORT: String(custodyDaemonPort),
    PUBLIC_WS_BASE_URL: `ws://127.0.0.1:${process.env['XLN_LOCAL_PROD_SMOKE_WALLET_TESTS'] ? rpcPort + 2 : apiPort}`,
    PUBLIC_RELAY_URL: `ws://127.0.0.1:${process.env['XLN_LOCAL_PROD_SMOKE_WALLET_TESTS'] ? rpcPort + 2 : apiPort}/relay`,
    INTERNAL_RELAY_URL: `ws://127.0.0.1:${apiPort}/relay`,
    RELAY_URL: `ws://127.0.0.1:${apiPort}/relay`,
    PUBLIC_RPC: `http://127.0.0.1:${apiPort}/rpc`,
    XLN_MIN_DISK_FREE_BYTES: '1',
    // The load driver is the only client of this local mesh and observes the
    // Hub's committed book to decide when a round completed. The public
    // per-client budget would rate-limit that observation and report a driver
    // limit instead of the Hub's settlement capacity.
    XLN_RADAPTER_READ_BURST: process.env['XLN_RADAPTER_READ_BURST'] || '2000',
    XLN_RADAPTER_READ_PER_SEC: process.env['XLN_RADAPTER_READ_PER_SEC'] || '1000',
    XLN_RADAPTER_CONTROL_BURST: process.env['XLN_RADAPTER_CONTROL_BURST'] || '2000',
    XLN_RADAPTER_CONTROL_PER_SEC: process.env['XLN_RADAPTER_CONTROL_PER_SEC'] || '1000',
    XLN_RADAPTER_SEND_BURST: process.env['XLN_RADAPTER_SEND_BURST'] || '2000',
    XLN_RADAPTER_SEND_PER_SEC: process.env['XLN_RADAPTER_SEND_PER_SEC'] || '1000',
    ...(inheritedProcessEnv['XLN_GOSSIP_PROFILE_LOOKUP_PER_CLIENT_LIMIT'] ? {
      XLN_GOSSIP_PROFILE_LOOKUP_PER_CLIENT_LIMIT:
        inheritedProcessEnv['XLN_GOSSIP_PROFILE_LOOKUP_PER_CLIENT_LIMIT'],
      XLN_GOSSIP_PROFILE_LOOKUP_GLOBAL_LIMIT:
        inheritedProcessEnv['XLN_GOSSIP_PROFILE_LOOKUP_GLOBAL_LIMIT'] || '',
    } : {}),
    MARKET_MAKER_BOOTSTRAP_LOOP_MS: process.env['MARKET_MAKER_BOOTSTRAP_LOOP_MS'] || '1',
    MARKET_MAKER_STEADY_QUOTES_ENABLED:
      process.env['MARKET_MAKER_STEADY_QUOTES_ENABLED'] ||
      (process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE'] === '1' ? '0' : '1'),
    XLN_RUNTIME_TICK_DELAY_MS: process.env['XLN_RUNTIME_TICK_DELAY_MS'] || '0',
    MARKET_MAKER_RUNTIME_TICK_DELAY_MS:
      process.env['MARKET_MAKER_RUNTIME_TICK_DELAY_MS'] || '0',
    MARKET_MAKER_API_YIELD_MS: process.env['MARKET_MAKER_API_YIELD_MS'] || '25',
    XLN_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME:
      process.env['XLN_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME'] || '0',
    XLN_MAX_ENTITY_TXS_PER_RUNTIME_FRAME:
      process.env['XLN_MAX_ENTITY_TXS_PER_RUNTIME_FRAME'] || '0',
    MARKET_MAKER_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME:
      process.env['MARKET_MAKER_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME'] || '0',
    MARKET_MAKER_MAX_ENTITY_TXS_PER_RUNTIME_FRAME:
      process.env['MARKET_MAKER_MAX_ENTITY_TXS_PER_RUNTIME_FRAME'] || '0',
    XLN_RUNTIME_PROCESS_SLOW_MS: process.env['XLN_RUNTIME_PROCESS_SLOW_MS'] || '250',
    XLN_ENTITY_FRAME_SLOW_MS: process.env['XLN_ENTITY_FRAME_SLOW_MS'] || '250',
    MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE:
      process.env['MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE'] || '1000',
    // Debug switch: with cross-J off the MM plans no cross routes and reports
    // cross health as not applicable, so a same-jurisdiction stand can be
    // isolated end to end. Passed through so the child MM sees the operator's
    // decision.
    XLN_MM_CROSS_J: process.env['XLN_MM_CROSS_J'] || '1',
    XLN_MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL: marketMakerEventsJsonlPath,
    ...(useSnapshotTemplate ? { XLN_MESH_PRESERVE_STATE_ON_RESET: '1' } : {}),
    ...(useSnapshotTemplate ? {
      XLN_MARKET_MAKER_DISABLE_RESTORE:
        process.env['XLN_MARKET_MAKER_DISABLE_RESTORE'] || '0',
    } : {}),
  });
  recordStage('server:started', { apiPort, marketMakerApiPort });

  const readyHealth = await waitForHealth();
  if (growth) await verifyLocalGrowth();
  if (hltH1Only) {
    if (process.env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE'] !== '1') {
      throw new Error('LOCAL_PROD_SMOKE_H1_ONLY_REQUIRES_LIVE_WORKLOAD');
    }
    await runProductionSwapLoadSmoke();
    if (!restartNativeUsers) await runAuthorityCheckpointRestart();
    // This launcher also runs smaller diagnostics. The workload validator is
    // the sole authority for TPS evidence, so the outer process reports only
    // that the production path and its drain/restart gates completed.
    console.log('[local-prod-smoke] green h1-production-path');
    return;
  }
  const marketMakerInfo = process.env['XLN_LOCAL_PROD_SMOKE_ASSERT_MM_INFO'] === '1'
    ? await assertMarketMakerInfoResponsive()
    : null;
  const bootstrap = marketMakerInfo?.bootstrap ?? readyHealth.bootstrap;
  if (!bootstrap) {
    throw new Error('LOCAL_PROD_SMOKE_BOOTSTRAP_INFO_MISSING');
  }
  if (!isHash64(bootstrap.readyHash)) {
    throw new Error('LOCAL_PROD_SMOKE_BOOTSTRAP_INFO_HASH_MISSING');
  }
  if (!isHash64(bootstrap.runtimeStateHash)) {
    throw new Error('LOCAL_PROD_SMOKE_BOOTSTRAP_INFO_RUNTIME_HASH_MISSING');
  }
  if (!isHash64(bootstrap.entityStateHash)) {
    throw new Error('LOCAL_PROD_SMOKE_BOOTSTRAP_INFO_ENTITY_HASH_MISSING');
  }
  emitDebugEvent('bootstrap-hash', {
    stage: 'bootstrap-ready',
    hash: bootstrap.readyHash,
    runtimeStateHash: bootstrap.runtimeStateHash,
    entityStateHash: bootstrap.entityStateHash,
  });
  if (marketMakerInfo && process.env['XLN_LOCAL_PROD_SMOKE_REQUIRE_IDLE_AFTER_READY'] === '1') {
    assertNoMarketMakerBootstrapBacklog(marketMakerInfo);
  }
  if (postBootstrapStabilityMs > 0) {
    recordStage('post-bootstrap:observed', { stabilityMs: postBootstrapStabilityMs });
    await sleep(postBootstrapStabilityMs);
    assertNoFatalChildLogs('post-bootstrap-stability');
    const rawPostBootstrapHealth = await fetchHealth();
    const postBootstrapDirectMarketMakerHealth = fetchMarketMakerHealth(rawPostBootstrapHealth);
    const postBootstrapHealth = healthWithDirectMarketMaker(rawPostBootstrapHealth, postBootstrapDirectMarketMakerHealth);
    if (!healthReady(postBootstrapHealth)) {
      throw new Error(
        `LOCAL_PROD_SMOKE_POST_BOOTSTRAP_HEALTH_REGRESSED last=${JSON.stringify(summarizeHealth(postBootstrapHealth))}`,
      );
    }
    const postBootstrapInfo = process.env['XLN_LOCAL_PROD_SMOKE_ASSERT_MM_INFO'] === '1'
      ? await assertMarketMakerInfoResponsive()
      : null;
    if (!marketMakerDepthReadyForSmoke(postBootstrapHealth)) {
      throw new Error(
        `LOCAL_PROD_SMOKE_POST_BOOTSTRAP_DEPTH_REGRESSED last=${JSON.stringify(summarizeHealth(postBootstrapHealth))}`,
      );
    }
    const postBootstrapHash = postBootstrapInfo?.bootstrap?.readyHash ?? postBootstrapHealth.bootstrap?.readyHash ?? bootstrap.readyHash;
    if (postBootstrapHash !== bootstrap.readyHash) {
      throw new Error(
        `LOCAL_PROD_SMOKE_POST_BOOTSTRAP_HASH_CHANGED before=${String(bootstrap.readyHash)} after=${String(postBootstrapHash)}`,
      );
    }
    recordStage('post-bootstrap:stable', summarizeHealth(postBootstrapHealth));
  }

  await runAuthorityCheckpointRestart();
  await runProductionSwapLoadSmoke();
  const exactWalletPass = walletTests && await runWalletBrowserGate({
    tests: walletTests, repoRoot, workDir, rpcPort, apiPort, ...(localBridge ? { custodyPort } : {}),
    start: (name, command, args, env) => startManaged(name, command, args, env).proc,
  });

  // Optional adversary branch AFTER same+cross books are green. Profiles only
  // exercise orchestrator recovery — they never alter MM quote formulas.
  const adversaryProfile = parseAdversaryProfile(
    process.env['XLN_ADVERSARY_PROFILE'] || process.env['XLN_LOCAL_PROD_SMOKE_ADVERSARY'],
  );
  if (adversaryProfile !== 'none') {
    recordStage('adversary:start', { profile: adversaryProfile });
    console.log(`CROSS_J_PHASE_BOOKS_READY adversary=${adversaryProfile}`);
    await runAdversaryProfile(adversaryProfile, {
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      fetchHealth: async () => {
        // Soft polls only: SIGKILL of MM (or brief control-plane bounce during
        // child replace) can make /api/health and MM /api/health unresponsive.
        // Returning a degraded snapshot keeps the adversary wait loop alive so
        // orchestrator restart/replace remains observable.
        try {
          const raw = await fetchHealth();
          const probe = fetchMarketMakerHealthProbe(raw);
          return healthWithDirectMarketMaker(raw, probe.payload) as MeshHealthPayload;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.log(`[mm-mesh-adversary] health soft-fail: ${message}`);
          return {
            systemOk: false,
            marketMaker: { ok: false, startupPhase: null, cross: { ok: false } },
            process: { children: [] },
            hubs: [],
          };
        }
      },
      booksReady: (health) => {
        const mmChild = (health.process?.children ?? []).find(
          (child) => child.role === 'market-maker' && String(child.name || '').toUpperCase() === 'MM',
        );
        return mmChild?.online === true && marketMakerDepthReadyForSmoke(health as HealthPayload);
      },
      timeoutMs: 180_000,
    });
    // Post-adversary: hard fail — stack must be fully responsive again.
    let afterAdversary: HealthPayload | null = null;
    const afterDeadline = Date.now() + 60_000;
    while (Date.now() < afterDeadline) {
      try {
        const rawAfter = await fetchHealth();
        const afterProbe = fetchMarketMakerHealthProbe(rawAfter);
        if (afterProbe.transientError !== null) {
          throw new Error(afterProbe.transientError);
        }
        const candidate = healthWithDirectMarketMaker(rawAfter, afterProbe.payload);
        if (marketMakerFullDepthReady(candidate)) {
          afterAdversary = candidate;
          break;
        }
      } catch (error) {
        console.log(
          `[mm-mesh-adversary] post-check soft-fail: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!afterAdversary) {
      throw new Error(
        `LOCAL_PROD_SMOKE_ADVERSARY_BOOKS_NOT_READY profile=${adversaryProfile}`,
      );
    }
    recordStage('adversary:done', { profile: adversaryProfile, ...summarizeHealth(afterAdversary) });
    console.log(`[OK] phase=ADVERSARY profile=${adversaryProfile} books=ready`);
  }
  let epochRotations: EpochRotationEvidence[] | undefined;
  if (requireEpochRotation) {
    assertNoFatalChildLogs('pre-epoch-inspection');
    await commitPostRotationProofFrames();
    await stopManaged();
    epochRotations = await inspectEpochRotations();
    recordStage('storage-epoch:verified', epochRotations);
  }
  const metrics: BootstrapMetrics = {
    schema: 'xln-local-prod-bootstrap-benchmark-v1',
    elapsedMs: Date.now() - smokeStartedAt,
    stages,
    bootstrapHash: bootstrap.readyHash,
    runtimeStateHash: bootstrap.runtimeStateHash,
    entityStateHash: bootstrap.entityStateHash,
    restoredEntityStateHash: isHash64(bootstrap.restoredEntityStateHash)
      ? bootstrap.restoredEntityStateHash
      : null,
    workDir,
    eventsJsonl: eventsJsonlPath,
    marketMakerEventsJsonl: marketMakerEventsJsonlPath,
    ...(epochRotations ? { epochRotations } : {}),
    ...(useSnapshotTemplate ? { templateDir } : {}),
  };
  const metricsPath = process.env['XLN_LOCAL_PROD_SMOKE_METRICS_JSON'] || join(workDir, 'bootstrap-metrics.json');
  writeFileSync(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`);
  console.log(
    `[local-prod-smoke] bootstrapHash=${metrics.bootstrapHash} runtimeStateHash=${metrics.runtimeStateHash} entityStateHash=${metrics.entityStateHash} metrics=${metricsPath}`,
  );
  if (exactWalletPass) recordSelectiveRerunPass('e2e', exactWalletPass);
  console.log('[local-prod-smoke] green');
};

try {
  await main();
} catch (error) {
  emitDebugEvent('fatal', { stage: 'local-prod-smoke', error: normalizeError(error) });
  throw error;
} finally {
  try {
    await stopManaged();
    assertLocalTestPortsFree(localTestLease.ports);
  } finally {
    hltLaneLease?.release();
    localTestLease.release();
    if (standLock) releaseStandLock(standLock);
    process.off('SIGINT', handleSigint);
    process.off('SIGTERM', handleSigterm);
  }
}
