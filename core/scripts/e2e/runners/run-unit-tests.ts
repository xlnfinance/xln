#!/usr/bin/env bun

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { localUnitTestWorkerCount, readUsableCores } from '../harness/local-test-port-lease';
import { cleanupTestArtifactsBeforeRun, TEST_ARTIFACT_CLEANUP_DONE_ENV } from '../harness/test-artifact-cleanup';
import { assertEveryUnitTestFileRanOnce, nativeProcessSuites, slowestUnitTestFiles, type UnitTestFileReport } from './unit-test-files';
import { storageStress, unitTestManifest, workerDirectory } from './unit-test-plan';
import { sanitizeChildProcessEnv } from '../../../node/api/server/child-process-env';
import { assertCheckEnvironment } from '../../../../tools/checks/check-environment';

assertCheckEnvironment();

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const REQUIRED_CONTRACT_ARTIFACTS = [
  'jurisdictions/artifacts/solidity/ClauseEvaluator.sol/ClauseEvaluator.json',
  'jurisdictions/artifacts/solidity/Court.sol/Court.json',
  'jurisdictions/artifacts/solidity/EntityRegistry.sol/EntityRegistry.json',
  'jurisdictions/artifacts/solidity/Depository.sol/Depository.json',
];

// Bun 1.3.x can return empty captured stdout for nested Bun/Node children when
// these subprocess-contract tests run from the package root. The assertions
// themselves remain unchanged; a second Bun test process runs them from the
// runtime directory, where child stdio is captured correctly.
const SUBPROCESS_STDIO_TEST_FILES = [
  'custody/custody-bootstrap.test.ts',
  'testing/tooling/debug-disk.test.ts',
  'development/dev/dev-anvil-stack.test.ts',
  'development/dev/dev-radapter-keys.test.ts',
  'testing/infrastructure/playwright-global-setup.test.ts',
  'print-dev-links.test.ts',
];

// Startup, quiescence and the 25/100ms proxy window measure real deadlines.
// Run these, Git subprocesses and Playwright discovery before the parallel pool saturates
// the host. Keep each original deadline and resolve package paths at ROOT.
const ROOT_SUBPROCESS_TEST_FILES = [
  // On a cold checkout the launcher can regenerate Hardhat artifacts. Finish before any other chain reads them.
  'development/dev/dev-anvil-shutdown.test.ts',
  'dev-startup-hardening.test.ts',
  'operations/production/rollout-safety.test.ts',
  'operations/qa/changed.test.ts',
  'orchestrator/process/node-runtime-quiesce.test.ts',
  'orchestrator/http/orchestrator-proxy-security.test.ts',
  // Explorer p99 has a 50 ms wall-clock budget. Measure before CPU saturation.
  'storage/operations/storage-merkle-explorer-scale.test.ts',
  'testing/runner/e2e-managed-process.test.ts',
  'operations/health/prod-startup-wiring-part-2.test.ts',
  'testing/qa/playwright-target-discovery.test.ts',
  'testing/qa/qa-test-categories.test.ts',
];

// It builds and moves real Git checkouts, so it runs beside the Git suites above.
const CHECKOUT_TEST_FILE = 'scripts/deployment/prepare-remote-main.test.ts';

// These suites wait on a real clock (mined blocks, dispute windows, RPC back-off). Launching them
// beside the root --parallel pool guarantees none of them starts late and dominates the tail.
const REAL_CLOCK_TEST_FILES = [
  'network/jurisdiction/public-proof-smoke.test.ts',
  'jurisdiction/watchers/drain/j-watcher-backlog-drain.test.ts',
  'security/watchtower/watchtower-rpc-last-resort.test.ts',
  'network/jurisdiction/wrapped-native-listing.test.ts',
  'stand/evil-hub/evil-hub.test.ts',
];

const CLEANUP_ONLY_FLAGS = new Set(['--keep-test-artifacts', '--no-cleanup']);

const rawArgs = process.argv.slice(2);
const tsFirst = rawArgs.includes('--ts-first');
const passthrough = rawArgs.filter(arg => arg !== '--ts-first' && !CLEANUP_ONLY_FLAGS.has(arg));
const looksLikeExplicitTarget = (arg: string): boolean =>
  !arg.startsWith('-') && (existsSync(arg) || arg.includes('*') || /\.(test|spec)\.[cm]?[tj]sx?$/.test(arg));
const explicitTargets = passthrough.some(looksLikeExplicitTarget);
if (tsFirst && explicitTargets) throw new Error('TS_FIRST_REQUIRES_UNIT_PLAN');
const manifest = explicitTargets ? [] : unitTestManifest(ROOT, tsFirst);
// Worker pools live until process exit and would keep competing with later suites.
const workerFiles = manifest.filter(file => file.startsWith(workerDirectory + '/'));
const separate = [
  ...[...SUBPROCESS_STDIO_TEST_FILES, ...ROOT_SUBPROCESS_TEST_FILES, ...REAL_CLOCK_TEST_FILES]
    .map(file => 'core/__tests__/' + file),
  ...workerFiles,
  CHECKOUT_TEST_FILE,
  storageStress, // test:stress:storage
];
const reserved = new Set(separate);
const rootFiles = manifest.filter(file => !reserved.has(file));
if (!explicitTargets) {
  if (!workerFiles.length || !rootFiles.length) throw new Error('UNIT_TEST_GROUP_EMPTY');
  if (reserved.size !== separate.length) throw new Error('UNIT_TEST_GROUP_OVERLAP');
  for (const file of reserved) {
    if (!manifest.includes(file)) throw new Error('UNIT_SUBPROCESS_TEST_MISSING:' + file);
  }
}
const ROOT_IGNORE_PATTERNS = ['**/lab/debates/**'];
// Bun hands the files of the root run to one worker process per core of the host's load
// share. A worker keeps one module registry across its files, as the single process did.
const ROOT_JUNIT_REPORT = resolve(ROOT, '.logs/unit-tests/root.junit.xml');
const ROOT_RSS_REPORT = resolve(ROOT, '.logs/unit-tests/root.rss');
/** The default limit of AGENTS.md for one test. Bun's own five seconds fail tests that start processes whenever every core is busy.
 * A test with a limit of its own keeps it. */
const ROOT_TEST_TIMEOUT_MS = 30_000;
const rootTestArgs = [
  'test',
  ...(explicitTargets
    ? passthrough
    : [
        ...rootFiles.map(file => './' + file),
        ...passthrough,
        ...ROOT_IGNORE_PATTERNS.map(pattern => `--path-ignore-patterns=${pattern}`),
        `--parallel=${localUnitTestWorkerCount(readUsableCores())}`,
        `--timeout=${ROOT_TEST_TIMEOUT_MS}`,
        '--no-isolate',
        '--reporter=junit',
        `--reporter-outfile=${ROOT_JUNIT_REPORT}`,
      ]),
];

cleanupTestArtifactsBeforeRun({
  reason: 'unit-tests',
  scope: 'unit',
  argv: rawArgs,
});

const spawnCommand = (command: string, args: string[], cwd: string, stdio: 'inherit' | 'pipe'): ChildProcess =>
  spawn(command, args, {
    cwd,
    env: sanitizeChildProcessEnv({
      ...process.env,
      [TEST_ARTIFACT_CLEANUP_DONE_ENV]: '1',
    }),
    stdio: stdio === 'pipe' ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });

const exitCodeOf = (child: ChildProcess): Promise<number> =>
  new Promise<number>((resolveExit, rejectSpawn) => {
    // A binary missing from PATH emits `error` and never `exit`.
    child.once('error', rejectSpawn);
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      resolveExit(typeof code === 'number' ? code : signal ? 1 : 0);
    });
  });

const runCommand = async (command: string, args: string[], cwd: string): Promise<number> =>
  await exitCodeOf(spawnCommand(command, args, cwd, 'inherit'));

/** Run a real-clock suite beside the root pool, buffering output so logs do not interleave. */
const runTestsBeside = (
  file: string,
  args: string[],
): Promise<{ file: string; exitCode: number; output: string; seconds: number }> => {
  const startedAt = performance.now();
  const child = spawnCommand('bun', ['test', `./core/__tests__/${file}`, ...args], ROOT, 'pipe');
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
  return exitCodeOf(child).then(exitCode => ({
    file: `core/__tests__/${file}`,
    exitCode,
    output: Buffer.concat(chunks).toString('utf8'),
    seconds: (performance.now() - startedAt) / 1000,
  }));
};

const readPeakRssMib = (readReport: boolean): { mib: number; scope: 'children' | 'parent' } => {
  if (readReport && existsSync(ROOT_RSS_REPORT)) {
    const match = readFileSync(ROOT_RSS_REPORT, 'utf8').match(/XLN_MAX_RSS_KIB=(\d+)/);
    if (match) return { mib: Number(match[1]) / 1024, scope: 'children' };
  }
  const raw = process.resourceUsage().maxRSS;
  const kib = process.platform === 'darwin' ? raw / 1024 : raw;
  return { mib: kib / 1024, scope: 'parent' };
};

const reportTimingSummary = (junitXml: string, extra: readonly UnitTestFileReport[], readRssReport: boolean): void => {
  const rss = readPeakRssMib(readRssReport);
  console.log(`[unit-tests] peak RSS (${rss.scope}): ${rss.mib.toFixed(1)} MiB`);
  const slowest = slowestUnitTestFiles(junitXml, extra, 10);
  if (slowest.length === 0) return;
  console.log('[unit-tests] top 10 slowest files:');
  for (const entry of slowest) {
    console.log(`  ${entry.seconds.toFixed(2)}s  ${entry.file} (${entry.tests} tests)`);
  }
};

const ensureContractArtifacts = async (): Promise<void> => {
  const missing = REQUIRED_CONTRACT_ARTIFACTS.filter(path => !existsSync(resolve(ROOT, path)));
  if (missing.length === 0) return;
  console.log(`[unit-tests] compiling missing contract artifacts: ${missing.join(', ')}`);
  const exitCode = await runCommand('bash', ['scripts/sync-contract-artifacts.sh'], ROOT);
  if (exitCode !== 0) throw new Error(`UNIT_CONTRACT_ARTIFACT_COMPILE_FAILED:${exitCode}`);
  const stillMissing = REQUIRED_CONTRACT_ARTIFACTS.filter(path => !existsSync(resolve(ROOT, path)));
  if (stillMissing.length > 0) {
    throw new Error(`UNIT_CONTRACT_ARTIFACT_MISSING_AFTER_COMPILE:${stillMissing.join(',')}`);
  }
};

const runTests = async (args: string[], cwd: string): Promise<number> => await runCommand('bun', args, cwd);

await ensureContractArtifacts();

if (!explicitTargets) {
  if (tsFirst) {
    console.log('[unit-tests] TS-first defers the Rust build and binary suites', nativeProcessSuites);
  } else {
    // The full unit roots include native IPC and offline-import contracts. Build
    // their actual binary from this candidate instead of skipping an absent one
    // or accidentally testing a binary left by a different source revision.
    const rustExitCode = await runCommand(
      'cargo',
      ['build', '--release', '--manifest-path', 'rscore/Cargo.toml', '--workspace'],
      ROOT,
    );
    if (rustExitCode !== 0) process.exit(rustExitCode);
    process.env['XLN_RSCORE_REQUIRE_BINARY'] = '1';
  }
  const discovery = [...ROOT_SUBPROCESS_TEST_FILES.map(file => `core/__tests__/${file}`), CHECKOUT_TEST_FILE];
  const report = resolve(ROOT, '.logs/unit-tests/discovery.junit.xml');
  const args = ['test', ...discovery.map(file => './' + file), ...passthrough];
  if (!passthrough.length) {
    mkdirSync(dirname(report), { recursive: true });
    rmSync(report, { force: true });
    args.push('--reporter=junit', `--reporter-outfile=${report}`);
  }
  const discoveryExitCode = await runTests(args, ROOT);
  if (discoveryExitCode !== 0) process.exit(discoveryExitCode);
  if (!passthrough.length) {
    const ran = assertEveryUnitTestFileRanOnce(discovery, readFileSync(report, 'utf8'));
    console.log(`[unit-tests] sequential run: ${ran.tests} tests in ${ran.files} files, each file run exactly once`);
  }
  const workerExitCode = await runTests(['test', ...workerFiles.map(file => './' + file), ...passthrough], ROOT);
  if (workerExitCode !== 0) process.exit(workerExitCode);
}

if (!explicitTargets) {
  mkdirSync(dirname(ROOT_JUNIT_REPORT), { recursive: true });
  rmSync(ROOT_JUNIT_REPORT, { force: true });
  rmSync(ROOT_RSS_REPORT, { force: true });
}
const useGnuTime = !explicitTargets && process.platform === 'linux' && existsSync('/usr/bin/time');
const realClockRuns = explicitTargets ? [] : REAL_CLOCK_TEST_FILES.map(file => runTestsBeside(file, passthrough));
const rootExitCode = useGnuTime
  ? await runCommand('/usr/bin/time', ['-f', 'XLN_MAX_RSS_KIB=%M', '-o', ROOT_RSS_REPORT, 'bun', ...rootTestArgs], ROOT)
  : await runTests(rootTestArgs, ROOT);
if (explicitTargets) process.exit(rootExitCode);
// Wait for every real-clock suite even after a failure: each owns a chain process it must stop itself.
const realClockResults = await Promise.all(realClockRuns);
for (const { file, exitCode, output, seconds } of realClockResults) {
  console.log(`\n[unit-tests] real-clock suite ${file} exit=${exitCode} (${seconds.toFixed(2)}s)`);
  process.stdout.write(output);
}
const rootJunitXml = existsSync(ROOT_JUNIT_REPORT) ? readFileSync(ROOT_JUNIT_REPORT, 'utf8') : '';
const realClockTimings: UnitTestFileReport[] = realClockResults.map(({ file, output, seconds }) => ({
  file,
  tests: Number(output.match(/Ran (\d+) tests? across/)?.[1] ?? '0'),
  seconds,
}));
reportTimingSummary(rootJunitXml, realClockTimings, useGnuTime);
const realClockFailure = realClockResults.find(result => result.exitCode !== 0);
if (rootExitCode !== 0) process.exit(rootExitCode);
if (realClockFailure) process.exit(realClockFailure.exitCode);
// A name filter or other pass-through flag narrows the run on purpose; the unfiltered run owes every file.
if (passthrough.length === 0) {
  const ran = assertEveryUnitTestFileRanOnce(rootFiles, rootJunitXml);
  console.log(
    `[unit-tests] root run: ${ran.tests} tests in ${ran.files} files (plus ${realClockResults.length} real-clock suites), each file run exactly once`,
  );
}

const subprocessExitCode = await runTests(
  ['test', ...SUBPROCESS_STDIO_TEST_FILES.map(file => `./__tests__/${file}`), ...passthrough],
  resolve(ROOT, 'core'),
);

process.exit(subprocessExitCode);
