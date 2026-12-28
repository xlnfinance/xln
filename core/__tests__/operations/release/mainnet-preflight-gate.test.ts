import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { assertSoakSourceUnchanged, computeCodeFingerprint, soakBudgetMs } from '../../../scripts/release/run-soak-gate';
import { bindHealthToCandidate } from '../../../scripts/release/candidate-health-binding';
import { MAINNET_GATE } from '../../../scripts/release/mainnet-gate-constants';

import { runGateSteps } from '../../../scripts/release/gate-child-process';
import {
  buildMainnetPreflightSteps,
  completedMainnetPreflightVerdict,
  GATE_LAYERS,
  layerBudgetsMs,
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
      'e2e-direct-credit.spec.ts,e2e-account-credit.spec.ts,e2e-notifications.spec.ts',
      'e2e-collateral.spec.ts',
      'e2e-swap.spec.ts',
      'e2e-swap-cancel.spec.ts',
      'e2e-cross-swap.spec.ts,e2e-cross-swap-weth.spec.ts',
      'e2e-cross-swap-partial.spec.ts',
    ]) {
      const command = plan.stdout.split('\n').find(line => line.includes(`XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=${file} `));
      expect(command, `${profile} must execute ${file}`).toBeDefined();
      expect(command).toContain('bun run stand:run');
      expect(command).toContain('bun run prod:smoke:local');
    }
  });
}

const packageScripts = (): Record<string, string> =>
  (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

test('the three layers partition the stage table and the mainnet gate is their concatenation', () => {
  const all = buildMainnetPreflightSteps({ gitHead, layer: null });
  const byLayer = GATE_LAYERS.map(layer => buildMainnetPreflightSteps({ gitHead, layer }));

  expect(byLayer.flat()).toEqual(all);
  byLayer.forEach((steps, index) => {
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every(step => step.layer === GATE_LAYERS[index])).toBe(true);
  });
  expect(new Set(all.map(step => step.name)).size).toBe(all.length);
  expect(new Set(all.map(step => step.command)).size).toBe(all.length);
  expect(all.map(step => `${step.layer}:${step.category}`)).toEqual([
    'core:source', 'core:unit', 'core:parity', 'core:invariant', 'core:security',
    'paths:release', 'paths:e2e', 'paths:native', 'paths:recovery', 'paths:health',
    'endurance:scale',
  ]);
  expect(layerBudgetsMs(all)).toEqual(Object.fromEntries(byLayer.map((steps, index) =>
    [GATE_LAYERS[index]!, steps.reduce((sum, step) => sum + step.timeoutMs, 0)])));
});

test('unit tests gate every push and the stage commands carry the money, recovery and health evidence', () => {
  const core = buildMainnetPreflightSteps({ gitHead, layer: 'core' }).map(step => step.command);
  const paths = buildMainnetPreflightSteps({ gitHead, layer: 'paths' }).map(step => step.command);

  expect(core).toContain('bun run check');
  expect(core).toContain('bun run test:unit');
  expect(core).toContain('bun run rscore:check');
  expect(core).toContain('bun run security:audit-pack');
  expect(core.some(command => command.includes('derive-delta-property.test.ts'))).toBe(true);
  // Execute the canonical local/peer rejection and historical-proof vectors.
  // Deferred lending must stay closed; completing it is not a launch requirement.
  expect(core.some(command => command.includes('core/__tests__/proofs/fx-admission.test.ts'))).toBe(true);
  expect(paths).toContain('bun run gate:release');
  expect(paths).toContain('bun run test:e2e:full');
  expect(paths).toContain('bun run test:watchtower:smoke');
  expect(paths).toContain(bindHealthToCandidate('bun run prod:health:capped-testnet', gitHead));
});

test('predeploy runs every path except live health and cannot certify a release', () => {
  const options = { gitHead, layer: parseMainnetPreflightArgs(['--layer=predeploy']).layer };
  const plan = buildMainnetPreflightSteps(options);
  expect(plan.map(step => step.category)).toEqual(['release', 'e2e', 'native', 'recovery']);
  const results = plan.map(step => ({ ...step, status: 'pass' as const, code: 0 }));
  expect(completedMainnetPreflightVerdict(false, options, results)).toBe('MAINNET_PREFLIGHT_PARTIAL');
  expect(() => completedMainnetPreflightVerdict(false, { gitHead, layer: null }, results)).toThrow();
});

test('ts-first defers Rust unit binaries and parity and emits its own verdict, never MAINNET_PREFLIGHT_PASS', () => {
  const args = parseMainnetPreflightArgs(['--ts-first']);
  expect(args.tsFirst).toBe(true);
  const options = { gitHead, layer: args.layer, tsFirst: args.tsFirst };
  const plan = buildMainnetPreflightSteps(options);
  expect(plan).toHaveLength(10);
  expect(plan.find(step => step.category === 'unit')?.command).toBe('bun run test:unit --ts-first');
  expect(plan.some(step => step.category === 'parity')).toBe(false);
  expect(plan.some(step => step.command === 'bun run rscore:check')).toBe(false);
  expect(plan.some(step => step.command === 'bun run check')).toBe(true);
  const results = plan.map(step => ({ ...step, status: 'pass' as const, code: 0 }));
  expect(completedMainnetPreflightVerdict(false, options, results)).toBe('TS_FIRST_PREFLIGHT_PASS');
  expect(() => completedMainnetPreflightVerdict(false, { gitHead, layer: null }, results)).toThrow();
});

test('a red stage lets the rest of its layer run and stops the gate before the next layer', async () => {
  const steps = buildMainnetPreflightSteps({ gitHead, layer: null });
  const firstOf = (layer: string) => steps.find(step => step.layer === layer)!;
  for (const [layer, index] of GATE_LAYERS.map((name, position) => [name, position] as const)) {
    const ran: string[] = [];
    const { results, firstRed } = await runGateSteps(steps, {
      label: step => step.name,
      env: () => ({}),
      group: step => step.layer,
      runStep: async step => {
        ran.push(step.name);
        const red = step === firstOf(layer);
        return { ...step, status: red ? 'fail' : 'pass', code: red ? 7 : 0, durationMs: 0 };
      },
    });
    const reached = steps.filter(step => GATE_LAYERS.indexOf(step.layer) <= index).map(step => step.name);
    expect(ran).toEqual(reached);
    expect(results.map(step => step.name)).toEqual(reached);
    expect(firstRed).toMatchObject({ name: firstOf(layer).name, code: 7 });
  }
});

test('mainnet preflight runs the native TRON four flows on one never-used TVM ledger', () => {
  const stage = buildMainnetPreflightSteps({ gitHead, layer: 'paths' }).find(step => step.category === 'native')!;
  const native = stage.command.split(' && ');
  expect(native.slice(0, 2)).toEqual(['test -d "$XLN_TRON_STAND_PATH"', 'test ! -e "$XLN_TRON_STAND_PATH/config.conf"']);
  const phases = native.slice(2).map(command => command.split('native-stand.ts ')[1]);
  expect(phases).toEqual(['--deploy-graph', '--economic', '--runtime-import', '--cross-network', '--cross-swap', '--same-j', '--same-j-restore', '--watchtower', '--watchtower-restore',
    // These two move the time of the stand, so nothing may follow them.
    '--wallet-exit', '--cross-exit']);
  for (const command of native.slice(2)) expect(command).toContain('bun run stand:run --reason preflight-native-');
  // The stage may not end while a phase is still inside its own limit.
  const limits = native.slice(2).map(command => Number(command.match(/--timeout-ms (\d+)/)![1]));
  expect(stage.timeoutMs).toBe(limits.reduce((sum, limit) => sum + limit, 0));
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
    // Exercise the CLI and its real child-process boundary. The shell probe only observes env
    // and turns the native step red; no release or ledger command can run.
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
    const plan = buildMainnetPreflightSteps({ gitHead: report.gitHead, layer: null });
    expect(report.steps).toEqual(plan);
    expect(report.verdict).toBe('MAINNET_PREFLIGHT_FAIL');
    // The red native stage does not hide the rest of its layer; the next layer never starts.
    expect(report.results.map((row: { name: string }) => row.name))
      .toEqual(plan.filter(step => step.layer !== 'endurance').map(step => step.name));
    expect(report.results.filter((row: { code: number }) => row.code !== 0))
      .toMatchObject([{ layer: 'paths', category: 'native', code: 79 }]);
    const observed = readFileSync(join(root, 'observed-stand'), 'utf8');
    expect(dirname(observed)).toBe(join(root, 'db'));
    expect(basename(observed)).toStartWith('native-tron-preflight-');
    expect(statSync(observed).mode & 0o077).toBe(0);
    expect(readdirSync(observed)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('only a clean gate with all three layers receives the full pass marker', () => {
  for (const layer of [null, ...GATE_LAYERS]) {
    const options = { gitHead, layer };
    const results = buildMainnetPreflightSteps(options).map(step => ({
      ...step, status: 'pass' as const, code: 0,
    }));
    expect(completedMainnetPreflightVerdict(true, options, results)).toBe('MAINNET_PREFLIGHT_DIAGNOSTIC_ONLY');
    expect(completedMainnetPreflightVerdict(false, options, results)).toBe(
      layer === null ? 'MAINNET_PREFLIGHT_PASS' : 'MAINNET_PREFLIGHT_PARTIAL',
    );
  }
});

test('full gate rejects missing, duplicated or failed stage evidence', () => {
  const options = { gitHead, layer: null };
  const results = buildMainnetPreflightSteps(options).map(step => ({
    ...step, status: 'pass' as const, code: 0,
  }));
  expect(() => completedMainnetPreflightVerdict(false, { ...options, gitHead: 'b'.repeat(40) }, results))
    .toThrow('MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID');
  for (const invalid of [
    results.slice(0, -2),
    results.filter(row => row.category !== 'unit'),
    results.map(row => row.category === 'health' ? { ...row, command: 'bun run prod:health:capped-testnet' } : row),
    results.map(row => row.category === 'native' ? { ...row, name: 'unexpected workflow' } : row),
    results.map(row => row.category === 'scale' ? { ...row, command: 'true' } : row),
    results.map(row => row.category === 'scale' ? { ...row, category: 'health' as const } : row),
    results.map(row => row.category === 'native' ? { ...row, status: 'fail' as const } : row),
    results.map(row => row.category === 'scale' ? { ...row, code: 124 } : row),
  ]) {
    expect(() => completedMainnetPreflightVerdict(false, options, invalid))
      .toThrow('MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID');
  }
});

test('the mainnet package gate takes no layer flag and each layer gate reuses its runner', () => {
  const scripts = packageScripts();
  const runner = 'bun core/scripts/release/run-mainnet-preflight-gate.ts';
  expect(scripts['gate:mainnet']).toBe(runner);
  for (const layer of GATE_LAYERS) expect(scripts[`gate:${layer}`]).toBe(`${runner} --layer=${layer}`);
});

test('the endurance layer holds the bounded radapter scale evidence', () => {
  const steps = buildMainnetPreflightSteps({ gitHead, layer: 'endurance' });

  expect(steps.map(step => step.command)).toEqual(['bun run bench:radapter:hub100k:hot10k']);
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
});

test('mainnet preflight arg parser supports dry-run reports and one named layer', () => {
  expect(
    parseMainnetPreflightArgs(['--dry-run', '--allow-dirty', '--layer=paths', '--out', 'out.json']),
  ).toEqual({
    dryRun: true,
    allowDirty: true,
    layer: 'paths',
    tsFirst: false,
    keepTestArtifacts: false,
    outPath: 'out.json',
  });
  expect(parseMainnetPreflightArgs([]).layer).toBeNull();
  for (const retired of ['--layer=all', '--include-soak', '--include-scale']) {
    expect(() => parseMainnetPreflightArgs([retired])).toThrow();
  }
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
