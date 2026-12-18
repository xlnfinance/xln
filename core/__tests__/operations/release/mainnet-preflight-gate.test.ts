import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { assertSoakSourceUnchanged, computeCodeFingerprint, soakBudgetMs } from '../../../scripts/release/run-soak-gate';
import { bindHealthToCandidate } from '../../../scripts/release/candidate-health-binding';
import { MAINNET_GATE } from '../../../scripts/release/mainnet-gate-constants';

import {
  buildMainnetPreflightSteps,
  completedMainnetPreflightVerdict,
  parseMainnetPreflightArgs,
} from '../../../scripts/release/run-mainnet-preflight-gate';

const repoRoot = join(import.meta.dir, '..', '..', '..', '..');

const gitHead = 'a'.repeat(40);

for (const profile of ['ci', 'release']) {
  test(`${profile} executes required credit and swap journeys on the owning wallet stand`, () => {
    const plan = spawnSync(
      process.execPath,
      ['core/scripts/release/run-release-gate.ts', `--profile=${profile}`, '--plan'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(plan.status, plan.stderr).toBe(0);
    for (const file of [
      'e2e-direct-credit.spec.ts',
      'e2e-collateral.spec.ts',
      'e2e-swap.spec.ts',
      'e2e-swap-cancel.spec.ts',
      'e2e-cross-swap.spec.ts',
      'e2e-cross-swap-partial.spec.ts',
    ]) {
      const command = plan.stdout.split('\n').find(line => line.includes(`XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=${file} `));
      expect(command, `${profile} must execute ${file}`).toBeDefined();
      expect(command).toContain('bun run stand:run');
      expect(command).toContain('bun run prod:smoke:local');
    }
  });
}

test('mainnet preflight builds money, recovery, health, and full e2e evidence by default', () => {
  const steps = buildMainnetPreflightSteps({ gitHead, includeSoak: false, includeScale: false });
  const categories = steps.map(step => step.category);
  const commands = steps.map(step => step.command);

  expect(categories).toEqual(['source', 'invariant', 'security', 'release', 'e2e', 'native', 'recovery', 'health']);
  expect(commands).toContain('bun run check');
  expect(commands).toContain('bun run gate:release');
  expect(commands).toContain('bun run test:e2e:full');
  expect(commands).toContain(bindHealthToCandidate('bun run prod:health:capped-testnet', gitHead));
  expect(commands.some(command => command.includes('derive-delta-property.test.ts'))).toBe(true);
  // Execute the canonical local/peer rejection and historical-proof vectors.
  // Deferred lending must stay closed; completing it is not a launch requirement.
  expect(commands.some(command => command.includes('core/__tests__/proofs/fx-admission.test.ts'))).toBe(true);
});

test('mainnet preflight runs the native TRON four flows on one never-used TVM ledger', () => {
  const native = buildMainnetPreflightSteps({ gitHead, includeSoak: false, includeScale: false })
    .find(step => step.category === 'native')!.command.split(' && ');
  expect(native.slice(0, 2)).toEqual(['test -d "$XLN_TRON_STAND_PATH"', 'test ! -e "$XLN_TRON_STAND_PATH/config.conf"']);
  const phases = native.slice(2).map(command => command.split('native-stand.ts ')[1]);
  expect(phases).toEqual(['--deploy-graph', '--economic', '--runtime-import', '--cross-network', '--cross-swap', '--same-j', '--same-j-restore', '--watchtower', '--watchtower-restore']);
  for (const command of native.slice(2)) expect(command).toContain('bun run stand:run --reason preflight-native-');
  expect(native.filter(command => command.startsWith('XLN_TS_ACCOUNT_WORKERS=0 '))).toHaveLength(2);
  expect(native.filter(command => command.includes('XLN_TRON_SAME_J_CASE=preflight '))).toHaveLength(2);
});

test('mainnet gate children get a fresh cleanup scope and the native child gets a private stand', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'xln-preflight-env-')));
  try {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture'], { cwd: root });
    const bin = join(root, 'bin');
    mkdirSync(bin);
    for (const command of ['git', 'du']) symlinkSync(Bun.which(command)!, join(bin, command));
    // Exercise the CLI and its real child-process boundary. The shell probe only observes env;
    // it stops at the native step, before any release or ledger command can run.
    writeFileSync(join(bin, 'sh'), [
      '#!/bin/sh',
      '[ -z "${XLN_TEST_ARTIFACT_CLEANUP_DONE+set}" ] && [ -n "$XLN_TEST_ARTIFACT_RUN_TOKEN" ] || exit 81',
      'if [ "$XLN_TRON_STAND_PATH" != "parent-stand" ]; then',
      '  printf "%s" "$XLN_TRON_STAND_PATH" > observed-stand',
      '  exit 79',
      'fi',
    ].join('\n'), { mode: 0o700 });
    const result = spawnSync(process.execPath, [
      join(repoRoot, 'core/scripts/release/run-mainnet-preflight-gate.ts'), '--keep-test-artifacts', '--out', 'report.json',
    ], { cwd: root, timeout: 10_000, encoding: 'utf8', env: {
      PATH: bin, XLN_FOUNDRY_HOME: join(root, 'foundry'), XLN_MIN_DISK_FREE_BYTES: '1', XLN_TRON_STAND_PATH: 'parent-stand',
    } });
    expect(result.status, result.stderr).toBe(79);
    const report = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'));
    expect(report.steps).toEqual(buildMainnetPreflightSteps({
      gitHead: report.gitHead, includeScale: false, includeSoak: false,
    }));
    expect(report.results.at(-1)).toMatchObject({ category: 'native', code: 79 });
    const observed = readFileSync(join(root, 'observed-stand'), 'utf8');
    expect(dirname(observed)).toBe(join(root, 'db'));
    expect(basename(observed)).toStartWith('native-tron-preflight-');
    expect(statSync(observed).mode & 0o077).toBe(0);
    expect(readdirSync(observed)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('only a clean gate with both heavy stages receives the full pass marker', () => {
  for (const includeScale of [false, true]) {
    for (const includeSoak of [false, true]) {
      const options = { gitHead, includeScale, includeSoak };
      const results = buildMainnetPreflightSteps(options).map(step => ({
        ...step, status: 'pass' as const, code: 0,
      }));
      expect(results).toHaveLength(8 + Number(includeScale) + Number(includeSoak));
      expect(completedMainnetPreflightVerdict(true, options, results)).toBe('MAINNET_PREFLIGHT_DIAGNOSTIC_ONLY');
      expect(completedMainnetPreflightVerdict(false, options, results)).toBe(
        includeScale && includeSoak ? 'MAINNET_PREFLIGHT_PASS' : 'MAINNET_PREFLIGHT_PARTIAL',
      );
    }
  }
});

test('full gate rejects missing, duplicated or failed stage evidence even with both flags', () => {
  const options = { gitHead, includeScale: true, includeSoak: true };
  const results = buildMainnetPreflightSteps(options).map(step => ({
    ...step, status: 'pass' as const, code: 0,
  }));
  expect(() => completedMainnetPreflightVerdict(false, { ...options, gitHead: 'b'.repeat(40) }, results))
    .toThrow('MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID');
  for (const invalid of [
    results.slice(0, -2),
    results.map(row => row.category === 'health' ? { ...row, command: 'bun run prod:health:capped-testnet' } : row),
    results.map(row => row.category === 'native' ? { ...row, name: 'unexpected workflow' } : row),
    results.map(row => row.category === 'soak' ? { ...row, command: 'true' } : row),
    results.map(row => row.category === 'soak' ? { ...row, category: 'scale' as const } : row),
    results.map(row => row.category === 'native' ? { ...row, status: 'fail' as const } : row),
    results.map(row => row.category === 'scale' ? { ...row, code: 124 } : row),
  ]) {
    expect(() => completedMainnetPreflightVerdict(false, options, invalid))
      .toThrow('MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID');
  }
});

test('canonical mainnet package gate always includes soak and scale evidence', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  expect(pkg.scripts?.['gate:mainnet']).toBe(
    'bun core/scripts/release/run-mainnet-preflight-gate.ts --include-soak --include-scale',
  );
});

test('mainnet preflight opts into one-hour soak and bounded radapter scale evidence', () => {
  const steps = buildMainnetPreflightSteps({ gitHead, includeSoak: true, includeScale: true });

  expect(steps.map(step => step.command)).toContain('bun run bench:radapter:hub100k:hot10k');
  expect(steps.map(step => step.command)).toContain(
    `bun core/scripts/release/run-soak-gate.ts --profile=release --minutes=${MAINNET_GATE.soakMinutes}`,
  );
  expect(MAINNET_GATE.soakMinutes).toBe(60);
  expect(MAINNET_GATE.regressionThresholdPct).toBe(20);
});

test('the soak never ends a CI gate that is still inside its own step budgets', () => {
  const plan = spawnSync(process.execPath, ['core/scripts/release/run-release-gate.ts', '--profile=ci', '--plan'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const gateBudgetMs = [...plan.stdout.matchAll(/^ +timeoutMs=(\d+)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
  // Measured 2531 s on the 8-core gate host, 2026-12-18.
  expect(gateBudgetMs).toBeGreaterThan(2_531_000);
  const soakMs = soakBudgetMs('release', MAINNET_GATE.soakMinutes);
  // The hour, the gate in flight at the deadline, its 5 s kill grace and 60 s of bookkeeping.
  expect(soakMs).toBe(MAINNET_GATE.soakMinutes * 60_000 + gateBudgetMs + 5_000 + 60_000);
  expect(readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8')).toContain(
    `an uninterrupted 1 h soak up to ${Math.ceil(soakMs / 3_600_000)} h (\`soakBudgetMs\`:`,
  );
  const soak = buildMainnetPreflightSteps({ gitHead, includeSoak: true, includeScale: false }).at(-1)!;
  expect(soak.category).toBe('soak');
  expect(soak.timeoutMs).toBe(soakMs);
});

test('mainnet preflight arg parser supports dry-run reports and explicit heavy gates', () => {
  expect(
    parseMainnetPreflightArgs(['--dry-run', '--allow-dirty', '--include-soak', '--include-scale', '--out', 'out.json']),
  ).toEqual({
    dryRun: true,
    allowDirty: true,
    includeSoak: true,
    includeScale: true,
    keepTestArtifacts: false,
    outPath: 'out.json',
  });
});

test('mainnet preflight arg parser accepts explicit test artifact retention', () => {
  expect(parseMainnetPreflightArgs(['--keep-test-artifacts'])).toMatchObject({
    keepTestArtifacts: true,
  });
  expect(parseMainnetPreflightArgs(['--no-cleanup'])).toMatchObject({
    keepTestArtifacts: true,
  });
});

test('mainnet and release gates check disk before expensive browser/runtime gates', () => {
  const mainnetGate = readFileSync(join(repoRoot, 'core/scripts/release/run-mainnet-preflight-gate.ts'), 'utf8');
  const releaseGate = readFileSync(join(repoRoot, 'core/scripts/release/run-release-gate.ts'), 'utf8');

  expect(mainnetGate).toContain(
    "import { assertMinDiskFree, getMinDiskFreeBytes } from '../../support/storage-monitor';",
  );
  expect(mainnetGate).toContain('minDiskFreeBytes: getMinDiskFreeBytes(),');
  expect(mainnetGate).toContain('console.log(`minDiskFreeBytes=${getMinDiskFreeBytes()}`);');
  expect(mainnetGate.indexOf('cleanupTestArtifactsBeforeRun({')).toBeLessThan(
    mainnetGate.indexOf('assertMinDiskFree();'),
  );
  expect(mainnetGate.indexOf('assertMinDiskFree();')).toBeLessThan(mainnetGate.indexOf('printPlan(steps);'));
  expect(releaseGate).toContain(
    "import { assertMinDiskFree, getMinDiskFreeBytes } from '../../support/storage-monitor';",
  );
  expect(releaseGate).toContain('Disk guard: minFreeBytes=${getMinDiskFreeBytes()}');
  expect(releaseGate).toContain("if (profile !== 'quick') assertMinDiskFree();");
  expect(releaseGate.indexOf('cleanupTestArtifactsBeforeRun({ reason: `release-gate:${profile}` })')).toBeLessThan(
    releaseGate.indexOf("if (profile !== 'quick') assertMinDiskFree();"),
  );
});

test('CI source checks allow one cold Rust workspace build', () => {
  const releaseGate = readFileSync(join(repoRoot, 'core/scripts/release/run-release-gate.ts'), 'utf8');
  expect(releaseGate).toContain("{ name: 'source checks', command: 'bun run check:src', timeoutMs: 600_000 }");
});

test('release soak rejects source drift even when git status text stays unchanged', () => {
  const start = computeCodeFingerprint('release');
  expect(start.scope).toBe('release');
  expect(start.gitHead).toBe(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  expect(start.trackedFileCount).toBeGreaterThan(0);
  expect(() => assertSoakSourceUnchanged(start, { ...start, workspaceDirty: !start.workspaceDirty })).not.toThrow();
  for (const changed of [
    { ...start, gitHead: 'other' },
    { ...start, codeHash: 'other' },
    { ...start, gitStatus: start.gitStatus + '?? core/a.ts' },
  ]) expect(() => assertSoakSourceUnchanged(start, changed)).toThrow('SOAK_SOURCE_CHANGED');
});
