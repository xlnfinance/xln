#!/usr/bin/env bun

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { localUnitTestWorkerCount, readUsableCores } from '../harness/local-test-port-lease';
import { cleanupTestArtifactsBeforeRun, TEST_ARTIFACT_CLEANUP_DONE_ENV } from '../harness/test-artifact-cleanup';
import { assertEveryUnitTestFileRanOnce, discoverUnitTestFiles } from './unit-test-files';
import { sanitizeChildProcessEnv } from '../../../node/api/server/child-process-env';
import { assertCheckEnvironment } from '../../../../tools/checks/check-environment';

assertCheckEnvironment();

const DEFAULT_UNIT_TEST_TARGETS = ['core/__tests__', 'tests/unit', 'tests/frontend', 'native/__tests__'];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const REQUIRED_CONTRACT_ARTIFACTS = [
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

// These contracts execute the real Playwright CLI. Keep their original test
// deadlines, but do not inherit resources retained by the financial unit suite.
// Discovery resolves package paths from cwd, so this process must run at ROOT.
const ROOT_SUBPROCESS_TEST_FILES = [
  'operations/health/prod-startup-wiring-part-2.test.ts',
  'testing/qa/playwright-target-discovery.test.ts',
  'testing/qa/qa-test-categories.test.ts',
];

const STRESS_TEST_FILES = ['storage-hub-10k-checkpoint-rollover.test.ts'];

// These pools deliberately live until process exit. As in the owning Rust
// parity runner, isolate them so later financial/recovery tests retain their
// normal timeout budgets instead of competing with resident test workers.
const WORKER_TEST_DIRECTORY = 'core/__tests__/rscore/ts-worker';

const CLEANUP_ONLY_FLAGS = new Set(['--keep-test-artifacts', '--no-cleanup']);

const rawArgs = process.argv.slice(2);
const passthrough = rawArgs.filter(arg => !CLEANUP_ONLY_FLAGS.has(arg));
const looksLikeExplicitTarget = (arg: string): boolean =>
  !arg.startsWith('-') && (existsSync(arg) || arg.includes('*') || /\.(test|spec)\.[cm]?[tj]sx?$/.test(arg));
const explicitTargets = passthrough.some(looksLikeExplicitTarget);
if (!explicitTargets) {
  for (const file of [...SUBPROCESS_STDIO_TEST_FILES, ...ROOT_SUBPROCESS_TEST_FILES]) {
    if (!existsSync(resolve(ROOT, 'core/__tests__', file))) {
      throw new Error(`UNIT_SUBPROCESS_TEST_MISSING:${file}`);
    }
  }
}
const ROOT_IGNORE_PATTERNS = [
  ...[...SUBPROCESS_STDIO_TEST_FILES, ...ROOT_SUBPROCESS_TEST_FILES, ...STRESS_TEST_FILES].map(file => `**/${file}`),
  '**/rscore/ts-worker/**',
];
// Bun hands the files of the root run to one worker process per core of the host's load
// share. A worker keeps one module registry across its files, as the single process did.
const ROOT_JUNIT_REPORT = resolve(ROOT, '.logs/unit-tests/root.junit.xml');
const rootTestArgs = [
  'test',
  ...(explicitTargets
    ? passthrough
    : [
        ...DEFAULT_UNIT_TEST_TARGETS,
        ...passthrough,
        ...ROOT_IGNORE_PATTERNS.map(pattern => `--path-ignore-patterns=${pattern}`),
        `--parallel=${localUnitTestWorkerCount(readUsableCores())}`,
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

const runCommand = async (command: string, args: string[], cwd: string): Promise<number> => {
  const child: ChildProcess = spawn(command, args, {
    cwd,
    env: sanitizeChildProcessEnv({
      ...process.env,
      [TEST_ARTIFACT_CLEANUP_DONE_ENV]: '1',
    }),
    stdio: 'inherit',
  });
  return await new Promise<number>((resolveExit, rejectSpawn) => {
    // A binary missing from PATH emits `error` and never `exit`.
    child.once('error', rejectSpawn);
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      resolveExit(typeof code === 'number' ? code : signal ? 1 : 0);
    });
  });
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
  const discoveryExitCode = await runTests(
    ['test', ...ROOT_SUBPROCESS_TEST_FILES.map(file => `core/__tests__/${file}`), ...passthrough],
    ROOT,
  );
  if (discoveryExitCode !== 0) process.exit(discoveryExitCode);
  const workerExitCode = await runTests(['test', WORKER_TEST_DIRECTORY, ...passthrough], ROOT);
  if (workerExitCode !== 0) process.exit(workerExitCode);
}

if (!explicitTargets) mkdirSync(dirname(ROOT_JUNIT_REPORT), { recursive: true });
const rootExitCode = await runTests(rootTestArgs, ROOT);
if (rootExitCode !== 0 || explicitTargets) process.exit(rootExitCode);
// A name filter or other pass-through flag narrows the run on purpose; the unfiltered run owes every file.
if (passthrough.length === 0) {
  const ran = assertEveryUnitTestFileRanOnce(
    discoverUnitTestFiles(ROOT, DEFAULT_UNIT_TEST_TARGETS, ROOT_IGNORE_PATTERNS),
    readFileSync(ROOT_JUNIT_REPORT, 'utf8'),
  );
  console.log(`[unit-tests] root run: ${ran.tests} tests in ${ran.files} files, each file run exactly once`);
}

const subprocessExitCode = await runTests(
  ['test', ...SUBPROCESS_STDIO_TEST_FILES.map(file => `__tests__/${file}`), ...passthrough],
  resolve(ROOT, 'core'),
);

process.exit(subprocessExitCode);
