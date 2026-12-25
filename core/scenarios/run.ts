/**
 * CLI runner for scenarios — configurable backend (browservm | rpc)
 *
 * Usage:
 *   bun core/scenarios/run.ts                             # PARALLEL: run full scenario set
 *   bun core/scenarios/run.ts all                         # PARALLEL: same as above
 *   bun core/scenarios/run.ts lock-ahb                    # SINGLE: one scenario
 *   bun core/scenarios/run.ts lock-ahb --mode=rpc         # SINGLE: explicit mode
 *   bun core/scenarios/run.ts lock-ahb --mode=rpc --rpc=http://127.0.0.1:18545
 */

import { assertCheckEnvironment } from '../../tools/checks/check-environment';
import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import {
  cleanupTestArtifactsBeforeRun,
  keepLastPassedRuns,
  TEST_ARTIFACT_CLEANUP_DONE_ENV,
} from '../scripts/e2e/harness/test-artifact-cleanup';
import {
  assertBroadRunHasNoUnresolvedReruns,
  recordSelectiveRerunFailure,
  recordSelectiveRerunPass,
} from '../scripts/e2e/harness/selective-rerun/ledger';
import { computeRepositoryCodeFingerprint } from '../qa/tools/code-fingerprint';
import {
  acquireLocalTestPortLease,
  type LocalTestPortLease,
} from '../scripts/e2e/harness/local-test-port-lease';
import { stopProcessGroup } from '../scripts/e2e/runners/process-group';
import {
  assertScenarioRpcOutsideDev,
  buildScenarioIsolatedEnv,
  resolveScenarioIsolatedDbRoot,
} from './harness/scenario-isolation';
import { getScenario, resolveScenarioSet, SCENARIOS } from './runner/catalog';
import { canonicalHubEngine } from '../node/orchestrator/process/hub-engine-plan';

type PipedChildProcess = ChildProcessByStdio<null, Readable, Readable>;
const SCENARIO_PORT_OFFSETS = [0, 1, 2, 3, 4] as const;

const availableScenarioIds = (): string[] => SCENARIOS.map((scenario) => scenario.id);

const tsTag = (): string => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${ms}`;
};

function parseArgs(): {
  scenario?: string;
  mode?: string;
  rpc?: string;
  workers?: number;
  set?: string;
  trail?: string;
  inputTrace?: string;
  recording?: string;
  hubEngine?: string;
  single: boolean;
} {
  const args = process.argv.slice(2);
  const scenario = args.find(a => !a.startsWith('--'));

  const getFlag = (name: string): string | undefined => {
    const eqArg = args.find(a => a.startsWith(`--${name}=`));
    if (eqArg) return eqArg.split('=')[1];
    const idx = args.findIndex(a => a === `--${name}`);
    if (idx >= 0 && idx + 1 < args.length) {
      const value = args[idx + 1];
      if (value && !value.startsWith('--')) return value;
    }
    return undefined;
  };

  const workersRaw = getFlag('workers');
  const workers = workersRaw ? Number(workersRaw) : undefined;

  const parsed: {
    scenario?: string;
    mode?: string;
    rpc?: string;
    workers?: number;
    set?: string;
    trail?: string;
    inputTrace?: string;
    recording?: string;
    hubEngine?: string;
    single: boolean;
  } = { single: args.includes('--single') };
  if (scenario !== undefined) parsed.scenario = scenario;
  const mode = getFlag('mode');
  if (mode !== undefined) parsed.mode = mode;
  const rpc = getFlag('rpc');
  if (rpc !== undefined) parsed.rpc = rpc;
  if (Number.isFinite(workers as number)) parsed.workers = Math.max(1, Math.floor(workers as number));
  const set = getFlag('set');
  if (set !== undefined) parsed.set = set;
  const trail = getFlag('trail') ?? process.env['XLN_SCENARIO_TRAIL_DIR'];
  if (trail !== undefined) parsed.trail = trail;
  const inputTrace = getFlag('input-trace');
  if (inputTrace !== undefined) parsed.inputTrace = inputTrace;
  const recording = getFlag('recording');
  if (recording !== undefined) parsed.recording = recording;
  const hubEngine = getFlag('hub-engine');
  if (args.some(arg => arg === '--hub-engine' || arg.startsWith('--hub-engine='))
    && (hubEngine === undefined || hubEngine === '')) {
    throw new Error('SCENARIO_HUB_ENGINE_REQUIRED:ts');
  }
  if (hubEngine !== undefined) parsed.hubEngine = hubEngine;
  return parsed;
}

const utcTag = (): string => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

const writeScenarioTrail = async (
  scenario: string,
  seed: string,
  runtimeId: string,
  snapshots: readonly import('../runtime/types').EnvSnapshot[],
  beats: readonly import('./harness/narration').ScenarioNarrationBeat[],
  destination: string,
): Promise<string> => {
  const { networkTrailFromSnapshots, serializeNetworkTrailV1 } = await import('./network-trail');
  const { safeStringify } = await import('../protocol/serialization');
  const requested = resolve(destination);
  const trailPath = requested.endsWith('.trail.json')
    ? requested
    : join(requested, `${scenario}-${utcTag()}.trail.json`);
  mkdirSync(dirname(trailPath), { recursive: true });
  const trail = networkTrailFromSnapshots(runtimeId, snapshots, beats);
  writeFileSync(trailPath, serializeNetworkTrailV1(trail), 'utf8');
  const manifestPath = trailPath.replace(/\.trail\.json$/, '.manifest.json');
  const manifest = {
    scenario,
    seed,
    gitSha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    frameCount: trail.index.frames.length,
    trail: basename(trailPath),
  };
  writeFileSync(manifestPath, `${safeStringify(manifest, 2)}\n`, 'utf8');
  console.log(`SCENARIO_TRAIL_WRITTEN:${trailPath}:frames=${manifest.frameCount}`);
  return trailPath;
};

function tail(path: string, lines = 60): string {
  try {
    const text = readFileSync(path, 'utf8');
    const chunks = text.split('\n');
    return chunks.slice(-lines).join('\n');
  } catch (error) {
    return `(unable to read log tail: ${error instanceof Error ? error.message : String(error)})`;
  }
}

async function stopProcess(proc: PipedChildProcess | null): Promise<void> {
  if (!proc || !proc.pid) return;
  await stopProcessGroup({
    pid: proc.pid,
    termTimeoutMs: 4_000,
    killTimeoutMs: 1_000,
    timeoutError: `SCENARIO_PROCESS_GROUP_STOP_TIMEOUT:${proc.pid}`,
  });
}

const verifyScenarioPersistence = async (
  env: import('../runtime/types').RuntimeReplica,
  scenario: string,
): Promise<void> => {
  const { closeInfraDb, closeRuntimeDb, getLiveJAdapterEntries, loadEnvFromDB } = await import('../runtime');
  const {
    computeCanonicalEntityHashesFromEnv,
    computeCanonicalStateHashFromEnv,
  } = await import('../node/storage/canonical-hash');
  const { buildDurableRuntimeMachineSnapshot } = await import('../node/storage/wal/snapshot');
  const { buildRuntimeStateDiffReport } = await import('../qa/tools/runtime-state-diff');
  const { safeStringify } = await import('../protocol/serialization');
  const expected = computeCanonicalStateHashFromEnv(env);
  await Promise.all(getLiveJAdapterEntries(env).map(({ adapter }) => adapter.stopWatchingAndWait()));
  await closeRuntimeDb(env);
  await closeInfraDb(env);
  const restored = await loadEnvFromDB(env.runtimeId, env.runtimeSeed);
  if (!restored) throw new Error(`SCENARIO_RECOVERY_MISSING:${scenario}`);
  try {
    const actual = computeCanonicalStateHashFromEnv(restored);
    if (actual !== expected) {
      const entityDiff = buildRuntimeStateDiffReport(
        computeCanonicalEntityHashesFromEnv(env),
        computeCanonicalEntityHashesFromEnv(restored),
      );
      const runtimeDiff = buildRuntimeStateDiffReport(
        buildDurableRuntimeMachineSnapshot(env),
        buildDurableRuntimeMachineSnapshot(restored),
      );
      throw new Error(
        `SCENARIO_RECOVERY_ROOT_MISMATCH:${scenario}:expected=${expected}:actual=${actual}:` +
        `liveHeight=${env.state.height}:restoredHeight=${restored.state.height}:` +
        `liveTimestamp=${env.state.timestamp}:restoredTimestamp=${restored.state.timestamp}:` +
        `entity=${safeStringify(entityDiff.firstDifference)}:` +
        `runtime=${safeStringify(runtimeDiff.firstDifference)}`,
      );
    }
    console.log(`SCENARIO_RECOVERY_PASS:${scenario}:height=${restored.state.height}:root=${actual}`);
  } finally {
    await closeRuntimeDb(restored);
    await closeInfraDb(restored);
  }
};

type ParallelResult = {
  scenario: string;
  workerId: number;
  status: 'passed' | 'failed';
  durationMs: number;
  logPath: string;
  error?: string;
};

const acquireScenarioLeases = async (count: number): Promise<LocalTestPortLease[]> => {
  const leases: LocalTestPortLease[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      leases.push(await acquireLocalTestPortLease({
        requiredOffsets: SCENARIO_PORT_OFFSETS,
        timeoutMs: 25_000,
      }));
    }
    return leases;
  } catch (error) {
    for (const lease of leases) lease.release();
    throw error;
  }
};

async function runParallelScenarios(mode: string, workersArg?: number, setName?: string): Promise<number> {
  cleanupTestArtifactsBeforeRun({ reason: 'scenarios', argv: process.argv.slice(2) });
  const set = (setName || process.env['SCENARIO_SET'] || 'full').toLowerCase();
  const entries = resolveScenarioSet(set).map((id) => {
    const entry = getScenario(id);
    if (!entry) throw new Error(`SCENARIO_SET_UNKNOWN_ID:${set}:${id}`);
    return entry;
  });
  const scenarios = entries.map(entry => entry.id);
  if (new Set(scenarios).size !== scenarios.length) throw new Error(`DUPLICATE_SCENARIO_IN_SET:${set}`);
  if (scenarios.length === 0) {
    console.error('No scenarios configured for parallel run');
    return 1;
  }

  const parallelScenarios = entries.filter(entry => !entry.requiresStress).map(entry => entry.id);
  const exclusiveScenarios = entries.filter(entry => entry.requiresStress).map(entry => entry.id);
  const workers = Math.max(1, Math.min(workersArg ?? 4, parallelScenarios.length || 1));
  const logsDir = resolve(process.cwd(), '.logs', 'scenarios-parallel', tsTag());
  mkdirSync(logsDir, { recursive: true });
  const leases = await acquireScenarioLeases(workers);

  console.log('\n' + '='.repeat(72));
  console.log('Parallel Scenario Runner (isolated RPC per worker; in-memory gossip)');
  console.log('='.repeat(72));
  console.log(`Set       : ${set}`);
  console.log(`Mode      : ${mode}`);
  console.log(`Scenarios : ${scenarios.join(', ')}`);
  console.log(`Workers   : ${workers} parallel; ${exclusiveScenarios.length} exclusive`);
  console.log(`Logs      : ${logsDir}`);
  console.log('='.repeat(72) + '\n');

  const results: ParallelResult[] = [];

  const runOne = async (
    scenario: string,
    workerId: number,
    lease: LocalTestPortLease,
  ): Promise<ParallelResult> => {
    const startedAt = Date.now();
    const logPath = join(logsDir, `${String(workerId).padStart(2, '0')}-${scenario}.log`);
    const log = createWriteStream(logPath, { flags: 'w' });
    let scenarioProc: PipedChildProcess | null = null;

    try {
      const rpcUrl = `http://127.0.0.1:${lease.basePort}`;
      const dbPath = join(logsDir, `db-worker-${workerId}-${scenario}`);
      mkdirSync(dbPath, { recursive: true });

      log.write(`scenario=${scenario}\nworker=${workerId}\nrpc=${rpcUrl}\nnetwork=in-memory-gossip\n\n`);

      scenarioProc = spawn('bun', [
        'core/scenarios/run.ts',
        scenario,
        `--mode=${mode}`,
        `--rpc=${rpcUrl}`,
        '--single',
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...buildScenarioIsolatedEnv(process.env, dbPath, rpcUrl),
          [TEST_ARTIFACT_CLEANUP_DONE_ENV]: '1',
          JADAPTER_MODE: mode,
          XLN_ENTITY_STATE_ROOT_AUDIT: '1',
          XLN_SCENARIO_DB_ROOT: dbPath,
          XLN_SCENARIO_LEASE_BASE: String(lease.basePort),
        },
      });

      const activeScenarioProc = scenarioProc;
      activeScenarioProc.stdout.on('data', (c) => log.write(c.toString()));
      activeScenarioProc.stderr.on('data', (c) => log.write(c.toString()));

      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        activeScenarioProc.once('error', rejectExit);
        activeScenarioProc.once('exit', resolveExit);
      });

      if (code !== 0) {
        return {
          scenario,
          workerId,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          logPath,
          error: `exit_code_${code}`,
        };
      }

      return {
        scenario,
        workerId,
        status: 'passed',
        durationMs: Date.now() - startedAt,
        logPath,
      };
    } catch (error) {
      return {
        scenario,
        workerId,
        status: 'failed',
        durationMs: Date.now() - startedAt,
        logPath,
        error: (error as Error).message,
      };
    } finally {
      await stopProcess(scenarioProc);
      log.end();
    }
  };

  let nextParallel = 0;
  const workerLoop = async (workerId: number) => {
    while (true) {
      const idx = nextParallel++;
      if (idx >= parallelScenarios.length) return;
      const scenario = parallelScenarios[idx]!;
      console.log(`▶️  [worker ${workerId}] ${scenario}`);
      const lease = leases[workerId];
      if (!lease) throw new Error(`SCENARIO_WORKER_LEASE_MISSING:${workerId}`);
      const result = await runOne(scenario, workerId, lease);
      results.push(result);
      const seconds = (result.durationMs / 1000).toFixed(1);
      if (result.status === 'passed') {
        console.log(`✅ [worker ${workerId}] ${scenario} passed in ${seconds}s`);
      } else {
        console.log(`❌ [worker ${workerId}] ${scenario} failed in ${seconds}s (${result.error || 'unknown'})`);
      }
    }
  };

  const startedAt = Date.now();
  try {
    await Promise.all(Array.from({ length: workers }, (_, i) => workerLoop(i)));
    // Exclusive scenarios use worker 0; nested production stands need a free lease.
    for (const lease of leases.slice(1)) lease.release();
    for (const scenario of exclusiveScenarios) {
      console.log(`▶️  [exclusive] ${scenario}`);
      const lease = leases[0];
      if (!lease) throw new Error('SCENARIO_EXCLUSIVE_LEASE_MISSING');
      const result = await runOne(scenario, 0, lease);
      results.push(result);
      const seconds = (result.durationMs / 1000).toFixed(1);
      console.log(`${result.status === 'passed' ? '✅' : '❌'} [exclusive] ${scenario} ${result.status} in ${seconds}s`);
    }
  } finally {
    for (const lease of leases) lease.release();
  }
  const totalMs = Date.now() - startedAt;

  const byName = new Map(results.map(result => [result.scenario, result]));
  if (results.length !== scenarios.length || byName.size !== results.length) {
    throw new Error(`SCENARIO_RESULTS_INCOMPLETE:expected=${scenarios.length}:received=${results.length}:unique=${byName.size}`);
  }
  const ordered = scenarios.map(name => {
    const result = byName.get(name);
    if (!result) throw new Error(`SCENARIO_RESULT_MISSING:${name}`);
    return result;
  });
  const failed = ordered.filter(r => r.status === 'failed');

  console.log('\n' + '='.repeat(72));
  console.log('Summary');
  console.log('='.repeat(72));
  for (const r of ordered) {
    const sec = (r.durationMs / 1000).toFixed(1);
    console.log(`${r.status === 'passed' ? 'PASS' : 'FAIL'}  ${r.scenario.padEnd(18)} ${sec.padStart(8)}s worker=${r.workerId}`);
  }
  console.log('-'.repeat(72));
  console.log(`Total wall time: ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`Logs: ${logsDir}`);

  if (failed.length > 0) {
    for (const f of failed) {
      console.log(`\n--- ${f.scenario} (tail: ${f.logPath}) ---`);
      console.log(tail(f.logPath, 60));
      // GitHub shows job logs to signed-in people only, annotations to everyone.
      if (process.env['GITHUB_ACTIONS']) console.log(`::error title=${f.scenario}::${tail(f.logPath, 30).replaceAll('\n', '%0A')}`);
    }
    return 1;
  }
  return 0;
}

async function main() {
  assertCheckEnvironment();
  if (process.argv.slice(2).some(argument => argument === '--help' || argument === '-h')) {
    console.log('Usage: bun core/scenarios/run.ts [all|<scenario>] [--hub-engine=ts] [--mode=browservm|rpc] [--rpc=URL] [--workers=N] [--trail=DIR|FILE] [--input-trace=FILE] [--recording=FILE] [--single]');
    console.log(`\nAvailable scenarios: ${availableScenarioIds().join(', ')}`);
    return;
  }
  const { scenario, mode, rpc, workers, set, trail, inputTrace, recording, single, hubEngine } = parseArgs();
  if (hubEngine !== undefined) process.env['XLN_HLT_ENGINE'] = hubEngine;
  canonicalHubEngine('H1');

  const requestedMode = (mode || process.env['JADAPTER_MODE'] || 'rpc').toLowerCase();
  const runAll = !single && (!scenario || scenario === 'all');

  if (runAll && inputTrace) throw new Error('SCENARIO_INPUT_TRACE_REQUIRES_SINGLE_SCENARIO');
  if (runAll && recording) throw new Error('SCENARIO_RECORDING_REQUIRES_SINGLE_SCENARIO');
  if (recording) process.env['XLN_STORAGE_CANONICAL_HASH_PERIOD_FRAMES'] = '1';
  if (runAll) {
    const selected = resolveScenarioSet((set || process.env['SCENARIO_SET'] || 'full').toLowerCase());
    assertBroadRunHasNoUnresolvedReruns(undefined, { kind: 'scenario', targets: selected });
    const code = await runParallelScenarios(requestedMode, workers, set);
    process.exit(code);
  }

  if (!scenario) {
    console.log('Usage: bun core/scenarios/run.ts [all|<scenario>] [--hub-engine=ts] [--mode=browservm|rpc] [--rpc=URL] [--workers=N] [--trail=DIR|FILE] [--input-trace=FILE] [--recording=FILE]');
    console.log(`\nAvailable scenarios: ${availableScenarioIds().join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const scenarioName = scenario;

  const entry = getScenario(scenarioName);
  if (!entry) {
    console.error(`Unknown scenario: "${scenarioName}". Available: ${availableScenarioIds().join(', ')}`);
    process.exitCode = 1;
    return;
  }

  cleanupTestArtifactsBeforeRun({ reason: 'scenario', argv: process.argv.slice(2) });
  process.env[TEST_ARTIFACT_CLEANUP_DONE_ENV] = '1';
  process.env['XLN_ENTITY_STATE_ROOT_AUDIT'] = '1';

  // Set env vars — scenarios read these via getJAdapterMode() / ensureJAdapter()
  if (mode) process.env['JADAPTER_MODE'] = mode;

  let ownedLease: LocalTestPortLease | null = null;
  let effectiveRpc = rpc;
  if (requestedMode !== 'browservm' && !effectiveRpc) {
    ownedLease = await acquireLocalTestPortLease({ requiredOffsets: SCENARIO_PORT_OFFSETS, timeoutMs: 25_000 });
    effectiveRpc = `http://127.0.0.1:${ownedLease.basePort}`;
    process.env['XLN_SCENARIO_LEASE_BASE'] = String(ownedLease.basePort);
  }
  if (effectiveRpc) assertScenarioRpcOutsideDev(effectiveRpc);
  const assignedLeaseBase = Number(process.env['XLN_SCENARIO_LEASE_BASE']);
  if (process.env['XLN_SCENARIO_LEASE_BASE'] !== undefined) {
    const assignedPort = effectiveRpc ? Number(new URL(effectiveRpc).port) : NaN;
    if (
      !Number.isSafeInteger(assignedLeaseBase) ||
      !Number.isSafeInteger(assignedPort) ||
      assignedPort < assignedLeaseBase ||
      assignedPort > assignedLeaseBase + 2
    ) throw new Error(`SCENARIO_ASSIGNED_LEASE_MISMATCH:${String(effectiveRpc)}`);
  }
  const assignedDbRoot = String(process.env['XLN_SCENARIO_DB_ROOT'] || '').trim();
  // Scenarios run side by side as processes and can start in one millisecond; the pid keeps their folders apart.
  const dbPathCandidate = assignedDbRoot
    ? resolve(assignedDbRoot)
    : resolve(process.cwd(), '.logs', 'scenarios-single', `${tsTag()}-${process.pid}`, scenario, 'db');
  const dbPath = resolveScenarioIsolatedDbRoot(dbPathCandidate);
  mkdirSync(dbPath, { recursive: true });
  process.env['XLN_SCENARIO_DB_ROOT'] = dbPath;
  Object.assign(process.env, buildScenarioIsolatedEnv(process.env, dbPath, effectiveRpc ?? null));

  console.log(`\n${'='.repeat(60)}`);
  console.log(`  Scenario: ${scenario}`);
  console.log(`  Mode: ${mode || process.env['JADAPTER_MODE'] || 'rpc'}`);
  if (effectiveRpc) console.log(`  RPC: ${effectiveRpc}`);
  console.log(`${'='.repeat(60)}\n`);

  const codeHash = computeRepositoryCodeFingerprint().codeHash;
  try {
    // Create fresh env — scenario self-boots from here
    const { createEmptyEnv } = await import('../runtime');
    const seed = String(process.env['XLN_RUNTIME_SEED'] || `${scenarioName}-cli-seed-42`);
    let env = createEmptyEnv(seed);
    // Narration beats are keyed by the Runtime the scenario was given, even if it returns another.
    const { startScenarioNarration } = await import('./harness/narration');
    const narration = startScenarioNarration(env);
    const trailDestination = trail;
    const trace = trailDestination || inputTrace
      ? (await import('../runtime/observability/runtime-trace')).startRuntimeTraceForTesting(env)
      : null;

    try {
      const completedReplica = await entry.run(env);
      if (completedReplica) env = completedReplica;
      if (recording) {
        const { buildPersistedRuntimeRecording } = await import('../runtime');
        const { safeStringify } = await import('../protocol/serialization');
        if (!env.runtimeId) throw new Error('SCENARIO_RECORDING_RUNTIME_ID_MISSING');
        const artifact = await buildPersistedRuntimeRecording(env, {
          signers: [{ index: 0, address: env.runtimeId, name: scenarioName }],
        });
        if (artifact.baseHeight >= artifact.targetHeight) {
          throw new Error(`SCENARIO_RECORDING_WAL_TAIL_REQUIRED:${artifact.baseHeight}`);
        }
        const destination = resolve(recording);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, safeStringify(artifact));
        console.log(`SCENARIO_RECORDING_WRITTEN:${destination}:base=${artifact.baseHeight}:target=${artifact.targetHeight}`);
      }
      if (entry.provePersistence) await verifyScenarioPersistence(env, scenarioName);
      if (inputTrace && trace) {
        const { safeStringify } = await import('../protocol/serialization');
        const destination = resolve(inputTrace);
        mkdirSync(dirname(destination), { recursive: true });
        const frames = trace.snapshots.map(snapshot => ({
          height: snapshot.state.height,
          runtimeInput: snapshot.runtimeInput,
          runtimeOutputs: snapshot.runtimeOutputs,
        }));
        if (frames.length === 0) throw new Error('SCENARIO_INPUT_TRACE_EMPTY');
        // Diagnostic wire evidence only; this has no checkpoint or per-frame root proof.
        writeFileSync(destination, safeStringify({ scenario: scenarioName, seed, codeHash, frames }));
        console.log(`SCENARIO_INPUT_TRACE_WRITTEN:${destination}:frames=${frames.length}`);
      }
      if (trailDestination && trace) {
        const runtimeId = env.runtimeId;
        if (!runtimeId) throw new Error('SCENARIO_TRAIL_RUNTIME_ID_MISSING');
        await writeScenarioTrail(scenarioName, seed, runtimeId, trace.snapshots, narration.read(), trailDestination);
      }
    } finally {
      trace?.stop();
      narration.stop();
    }
    recordSelectiveRerunPass('scenario', scenarioName);
    // .logs/scenarios-single/<run>/<scenario>/db; a folder that the caller assigned is the caller's.
    if (!assignedDbRoot) keepLastPassedRuns(resolve(dbPathCandidate, '../..'));

    console.log(`\n${'='.repeat(60)}`);
    console.log(`  ${scenarioName} COMPLETE`);
    console.log(`  Frames: ${env.state.height}`);
    console.log(`${'='.repeat(60)}\n`);
    return;
  } catch (error) {
    recordSelectiveRerunFailure({
      kind: 'scenario',
      target: scenario,
      failedCodeHash: codeHash,
      failedAt: new Date().toISOString(),
      reason: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
    });
    throw error;
  } finally {
    const { stopManagedScenarioAnvil } = await import('./harness/boot');
    await stopManagedScenarioAnvil();
    ownedLease?.release();
  }
}

main().then(() => {
  // Every owned process and port lease has already been released by main's
  // finally block. Scenario adapters may retain diagnostic poll timers; those
  // must not outlive a successful CLI gate or contend with the next stand.
  process.exit(0);
}).catch((error: unknown) => {
  const details = error instanceof Error
    ? `${error.name}: ${error.message}\n${error.stack ?? '(no stack)'}`
    : String(error);
  console.error('\nScenario FAILED:', details);
  process.exit(1);
});
