#!/usr/bin/env bun

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanupTestArtifactsBeforeRun, TEST_ARTIFACT_CLEANUP_DONE_ENV } from '../harness/test-artifact-cleanup';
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

// These suites wait on a real clock: mined blocks, dispute windows, RPC back-off. Run in line
// they were 275 s of a 520 s gate, nearly all of it sleep. Each leases its own ports and works
// in a fresh temp folder, so each runs in its own process beside the root suite.
const REAL_CLOCK_TEST_FILES = [
  'network/jurisdiction/public-proof-smoke.test.ts',
  'jurisdiction/watchers/j-watcher-backlog-drain.test.ts',
  'security/watchtower/watchtower-rpc-last-resort.test.ts',
  'network/jurisdiction/wrapped-native-listing.test.ts',
];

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
  for (const file of [...SUBPROCESS_STDIO_TEST_FILES, ...ROOT_SUBPROCESS_TEST_FILES, ...REAL_CLOCK_TEST_FILES]) {
    if (!existsSync(resolve(ROOT, 'core/__tests__', file))) {
      throw new Error(`UNIT_SUBPROCESS_TEST_MISSING:${file}`);
    }
  }
}
const rootTestArgs = [
  'test',
  ...(explicitTargets
    ? passthrough
    : [
        ...DEFAULT_UNIT_TEST_TARGETS,
        ...passthrough,
        ...SUBPROCESS_STDIO_TEST_FILES.map(file => `--path-ignore-patterns=**/${file}`),
        ...ROOT_SUBPROCESS_TEST_FILES.map(file => `--path-ignore-patterns=**/${file}`),
        ...STRESS_TEST_FILES.map(file => `--path-ignore-patterns=**/${file}`),
        ...REAL_CLOCK_TEST_FILES.map(file => `--path-ignore-patterns=**/${file}`),
        `--path-ignore-patterns=**/rscore/ts-worker/**`,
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
  new Promise<number>(resolveExit => {
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      resolveExit(typeof code === 'number' ? code : signal ? 1 : 0);
    });
  });

const runCommand = async (command: string, args: string[], cwd: string): Promise<number> =>
  await exitCodeOf(spawnCommand(command, args, cwd, 'inherit'));

/** A suite that runs beside the root one keeps its output until that one is done, so the two logs do not mix. */
const runTestsBeside = (file: string, args: string[]): Promise<{ file: string; exitCode: number; output: string }> => {
  const child = spawnCommand('bun', ['test', `core/__tests__/${file}`, ...args], ROOT, 'pipe');
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
  return exitCodeOf(child).then(exitCode => ({ file, exitCode, output: Buffer.concat(chunks).toString('utf8') }));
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

const realClockRuns = explicitTargets ? [] : REAL_CLOCK_TEST_FILES.map(file => runTestsBeside(file, passthrough));
const rootExitCode = await runTests(rootTestArgs, ROOT);
if (explicitTargets) process.exit(rootExitCode);
// Wait for every suite even after a failure: each owns a chain process it must stop itself.
const realClockResults = await Promise.all(realClockRuns);
for (const { file, exitCode, output } of realClockResults) {
  console.log(`\n[unit-tests] real-clock suite ${file} exit=${exitCode}`);
  process.stdout.write(output);
}
const realClockFailure = realClockResults.find(result => result.exitCode !== 0);
if (rootExitCode !== 0) process.exit(rootExitCode);
if (realClockFailure) process.exit(realClockFailure.exitCode);

const subprocessExitCode = await runTests(
  ['test', ...SUBPROCESS_STDIO_TEST_FILES.map(file => `__tests__/${file}`), ...passthrough],
  resolve(ROOT, 'core'),
);

process.exit(subprocessExitCode);
