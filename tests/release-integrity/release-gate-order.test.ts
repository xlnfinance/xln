import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SVELTE_SPECS } from '../../core/qa/flow/catalog.ts';
import { describeGateFailure, gateFailureAnnotation, shardGateUnits } from '../../core/scripts/release/gate-ci.ts';
import { buildMainnetPreflightSteps } from '../../core/scripts/release/run-mainnet-preflight-gate.ts';
import { XLN_RELEASE_PATHS } from '../../tools/release-snapshot/scope.ts';

type Workflow = {
  jobs: Record<string, {
    if?: string;
    needs?: string[];
    strategy?: { 'fail-fast': boolean; matrix: { shard: number[] } };
    uses?: string;
    steps: { name?: string; run?: string; uses?: string }[];
  }>;
};

const buildWorkflow = (path = '.github/workflows/build-and-test.yml'): Workflow =>
  Bun.YAML.parse(readFileSync(path, 'utf8')) as Workflow;

const collectTests = (path: string): string[] =>
  statSync(path).isDirectory()
    ? readdirSync(path).flatMap(name => collectTests(`${path}/${name}`))
    : path.endsWith('.test.ts') ? [path] : [];

const plannedSteps = (...args: string[]): string[] => {
  const result = Bun.spawnSync({
    cmd: ['bun', 'core/scripts/release/run-release-gate.ts', '--profile=ci', '--plan', ...args],
    cwd: process.cwd(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode).toBe(0);
  return [...result.stdout.toString().matchAll(/^\d+\. (.+)$/gm)].map(match => match[1]!);
};

const isCrossJReleaseTest = (name: string): boolean =>
  name.endsWith('.test.ts') &&
  ['cross-j', 'cross-jurisdiction', 'hash-ladder', 'pull-registry'].some(marker => name.includes(marker));

const collectCrossJReleaseTests = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'rscore' ? [] : collectCrossJReleaseTests(path);
    return entry.isFile() && isCrossJReleaseTest(entry.name) ? [path] : [];
  });

/** Wallet specs that no step names, each with its reason. */
const OUTSIDE_THE_PLAN: Readonly<Record<string, string>> = {
  'ui/tests/e2e-hub-outage-payout.spec.ts': 'its two phases are separated by the real dispute period of a day',
  'ui/tests/e2e-ledger-entry.spec.ts': 'the step Ledger release archive E2E starts it through its own script',
};

/** Every browser spec of the product. The lab is a separate project. */
const browserSpecs = (): string[] =>
  Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '*.spec.ts'])
    .stdout.toString().split('\n').filter(path => path && !path.startsWith('lab/') && existsSync(path)).sort();

describe('release gate ordering', () => {
  test('scopes diff cleanliness to the central XLN release paths', () => {
    const result = Bun.spawnSync({
      cmd: ['bun', 'core/scripts/release/run-release-gate.ts', '--quick', '--plan'],
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const expected = `git diff --check -- ${XLN_RELEASE_PATHS.join(' ')}`;

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(expected);
    expect(expected).not.toContain('brainvault');
  });

  test('only a pushed testnet tag publishes the test builds, and only that job may write', () => {
    const { on, permissions, jobs } = Bun.YAML.parse(readFileSync('.github/workflows/desktop-testnet.yml', 'utf8')) as {
      on: unknown; permissions: unknown; jobs: Record<string, { if?: string; needs?: string; permissions?: unknown }>;
    };
    expect(on).toEqual({ workflow_dispatch: null, push: { tags: ['testnet-*'] } });
    expect(permissions).toEqual({ contents: 'read' });
    expect(jobs['desktop']?.permissions).toBeUndefined();
    expect(jobs['publish']).toMatchObject({
      if: "github.event_name == 'push'", needs: 'desktop', permissions: { contents: 'write', actions: 'read' },
    });
  });

  test('every GitHub workflow action is pinned to an immutable commit', () => {
    const workflows = readdirSync('.github/workflows')
      .filter(name => /\.ya?ml$/.test(name))
      .map(name => `.github/workflows/${name}`);
    expect(workflows.length).toBeGreaterThan(0);
    for (const path of workflows) {
      const { jobs } = buildWorkflow(path);
      const actions = Object.values(jobs)
        .flatMap(job => [job, ...(job.steps ?? [])])
        .map(step => step.uses)
        .filter(ref => ref !== undefined);
      expect(actions.length).toBeGreaterThan(0);
      for (const action of actions) expect(action).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
    }
  });

  for (const profile of ['ci', 'release']) {
    test(`${profile} runs every wallet spec once, after cheaper release checks`, () => {
      const result = Bun.spawnSync({
        cmd: ['bun', 'core/scripts/release/run-release-gate.ts', `--profile=${profile}`, '--plan'],
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = result.stdout.toString();
      const commands = stdout.split('\n').map(line => line.trim());
      const browserCommands = commands.filter(command => command.includes('XLN_LOCAL_PROD_SMOKE_WALLET_TESTS='));
      expect(result.exitCode).toBe(0);
      const planned = browserCommands.flatMap(command => command.match(/WALLET_TESTS=(\S+)/)![1]!.split(','))
        .map(file => `ui/tests/${file}`);
      const unplanned = [...Object.keys(OUTSIDE_THE_PLAN), ...SVELTE_SPECS.filter(spec => spec.startsWith('ui/tests/'))];
      expect([...planned, ...unplanned].sort()).toEqual(browserSpecs().filter(spec => spec.startsWith('ui/tests/')));
      expect(readFileSync('scripts/verification/test-ledger-archive.sh', 'utf8')).toContain('e2e-ledger-entry.spec.ts');
      for (const command of browserCommands) {
        expect(command).toContain('bun run stand:run');
        expect(command).toContain('bun run prod:smoke:local');
      }
      const gas = commands.find(command => command.includes('--reason signed-exit-gas'));
      expect(gas).toContain('Dispute(GasAdmission|IngressGas|CounterGas)Test|FundingExitTest');
      expect(commands.indexOf(gas!)).toBeLessThan(commands.indexOf(browserCommands[0]!));
      expect(stdout).not.toMatch(/bun run test:e2e:(?:fast|core|full)/);
      // The step limits of the wallet gate together stay below the owner's four hours.
      const limitMs = [...stdout.matchAll(/timeoutMs=(\d+)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
      if (profile === 'ci') expect(limitMs).toBeLessThan(4 * 3_600_000);
    });
  }

  test('a browser spec outside the three directories that the release gate runs is refused', () => {
    // The test before this one compares ui/tests by name. The other two directories run whole.
    expect(browserSpecs().filter(spec => !/^(?:tests|frontend\/tests|ui\/tests)\//.test(spec))).toEqual([]);
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    const stages = buildMainnetPreflightSteps({ gitHead: 'a'.repeat(40), layer: 'paths' }).map(step => step.command);
    expect(stages).toContain('bun run test:e2e:full');
    expect(scripts['test:e2e:full']).toContain('run-e2e-parallel-isolated.ts --all ');
    expect(stages).toContain('bun run gate:release');
    const release = Bun.spawnSync(['bun', 'core/scripts/release/run-release-gate.ts', '--profile=release', '--plan']);
    expect(release.stdout.toString()).toContain('-- bun run --cwd frontend test --reporter=list\n');
  });

  test('every unit lands in exactly one shard, whole and in profile order', () => {
    const units = [3, 1, 2, 1, 1, 4, 1].map((steps, unit) =>
      Array.from({ length: steps }, (_, step) => ({ name: `${unit}.${step}`, command: '', timeoutMs: steps * 10 })),
    );
    for (const total of [1, 2, 3, 4, 9]) {
      const shards = Array.from({ length: total }, (_, index) => shardGateUnits(units, { index: index + 1, total }));
      expect(shards.flat().map(step => step.name).sort()).toEqual(units.flat().map(step => step.name).sort());
      for (const shard of shards) {
        expect(shard).toEqual(units.flat().filter(step => shard.includes(step)));
        for (const unit of units) expect([0, unit.length]).toContain(unit.filter(step => shard.includes(step)).length);
      }
    }
  });

  test('ordinary commands run Runtime scenarios and only release runs launch browsers', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    for (const alias of ['test', 'gate:quick', 'gate:ci', 'test:all:fast', 'test:all:quick', 'test:all:smoke']) {
      expect(scripts[alias]).toBe('bun run gate');
    }
    expect(scripts.gate).toBe('bun run test:scenarios:timeouts && bun run test:scenarios:core');
    expect(scripts['test:scenarios:timeouts']).toContain('payments/htlc/timing/originated-timeout.test.ts');
    expect(scripts['test:scenarios:core']).toContain('bun core/scenarios/run.ts all --set=core');
    const { jobs } = buildWorkflow();
    const release = "github.event_name == 'workflow_dispatch' && inputs.release";
    expect(jobs['e2e-tests']!.if).toBe(release);
    expect(jobs['e2e-tests-result']!.if).toBe(`always() && ${release}`);
    expect(jobs['wallet-types']!.steps.some(step => step.run === 'bun run test:unit')).toBe(true);
    expect(jobs['wallet-types']!.steps.some(step => step.run?.includes('playwright'))).toBe(false);
    expect(plannedSteps()).toContain('React discovery recovery');
  });

  test('the E2E job matrix runs every ci gate step in exactly one shard', () => {
    const job = buildWorkflow().jobs['e2e-tests']!;
    const shards = job.strategy!.matrix.shard;
    expect(job.strategy!['fail-fast']).toBe(false);
    expect(job.steps.find(step => step.name === 'Run CI release gate')?.run).toBe(
      `bun run gate:ci:release --shard=\${{ matrix.shard }}/${shards.length}`,
    );
    expect(buildWorkflow().jobs['e2e-tests-result']!.needs).toEqual(['e2e-tests']);
    const plans = shards.map(shard => plannedSteps(`--shard=${shard}/${shards.length}`));
    const all = plannedSteps();
    expect(plans.flat().sort()).toEqual([...all].sort());
    expect(new Set(all).size).toBe(all.length);
    for (const plan of plans) {
      // An artifact stand serves the build made by the step before it.
      for (const [build, stand] of [
        ['React production build', 'React production artifact E2E'],
        ['React outage build', 'React Hub outage exit E2E'],
      ] as const) {
        if (plan.includes(stand)) expect(plan[plan.indexOf(stand) - 1]).toBe(build);
      }
    }
  });

  test('the unit job matrix runs every unit in exactly one shard', () => {
    const job = buildWorkflow().jobs['unit-tests']!;
    const step = job.steps.find(entry => entry.name === 'Run TS unit tests one directory per process') as {
      run: string;
      env: { SHARDS: number };
    };
    const shards = job.strategy!.matrix.shard;
    expect(job.strategy!['fail-fast']).toBe(false);
    expect(shards).toHaveLength(step.env.SHARDS);
    expect(buildWorkflow().jobs['unit-tests-result']!.needs).toEqual(['unit-tests']);
    // Replace the test runner with a recorder; the step's own shell decides what runs.
    const bin = mkdtempSync(join(tmpdir(), 'xln-unit-shards-'));
    try {
      writeFileSync(join(bin, 'bun'), '#!/bin/sh\necho "RUN $*"\n', { mode: 0o755 });
      const runs = shards.map(shard => {
        const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step.run], {
          cwd: process.cwd(),
          env: { PATH: `${bin}:/usr/bin:/bin`, SHARD: String(shard), SHARDS: String(step.env.SHARDS) },
        });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString().split('\n').filter(line => line.startsWith('::group::'));
      });
      const units = runs.flat();
      expect(new Set(units).size).toBe(units.length);
      const directories = readdirSync('core/__tests__')
        .map(name => `core/__tests__/${name}`)
        .filter(path => statSync(path).isDirectory() && !path.endsWith('/rscore') && collectTests(path).length > 0);
      expect([...units].sort()).toEqual(
        [
          ...directories,
          'tests/unit/',
          'tests/frontend/',
          'brainvault/tests (portable)',
          'native/__tests__/',
          'cli/__tests__/',
          'packages/sdk/',
          'scripts/deployment/',
          'tools/agentic-dashboard/',
          'core/__tests__/*.test.ts',
          'core/__tests__/development/dev/dev-anvil-shutdown.test.ts',
          'core/__tests__/operations/hlt/sovereign-runtime-host.test.ts',
          'core/__tests__/storage/durability/lending-real-crash-recovery.test.ts',
        ]
          .map(unit => `::group::${unit}`)
          .sort(),
      );
      for (const run of runs) expect(run.length).toBeGreaterThan(units.length / 2 - 2);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('CI reports the failing service when Playwright has not started yet', () => {
    const reason = 'error: WALLET_GATE_SERVICE_NOT_READY:http://127.0.0.1:20003/api/tower/healthz:HTTP 503';
    expect(describeGateFailure([
      reason,
      '    at waitForService (wallet-gate.ts:36:13)',
      'Bun v1.4.3 (Linux x64)',
      'error: script "prod:smoke:local" exited with code 1',
      'error: script "stand:run" exited with code 1',
    ].join('\n'))).toBe(reason);
  });

  test('a Playwright helper failure keeps the locator when the stack lacks a spec path', () => {
    const failure = 'error: WALLET_GATE_PROCESS_FAILED:browser:1:null :: ui/tests/swap-cancellation.ts:37:cancel :: missing label';
    expect(describeGateFailure([
      failure,
      'error: WALLET_GATE_PROCESS_FAILED:browser:1:null',
      'error: script "prod:smoke:local" exited with code 1',
      'error: script "stand:run" exited with code 1',
    ].join('\n'))).toBe(failure);
  });

  test('a red gate step is annotated with its spec, line and first assertion', () => {
    const root = '/work/xln';
    expect(describeGateFailure([
      '420 |       \'browser\',',
      `error: WALLET_GATE_PROCESS_FAILED:browser:1 :: ui/tests/e2e-swap.spec.ts:88:swap fills :: Error: expect(locator).toBeVisible() failed`,
      `      at runWalletBrowserGate (${root}/core/scripts/operations/production/browser/wallet-gate.ts:425:23)`,
    ].join('\n'), root)).toBe('ui/tests/e2e-swap.spec.ts:88 Error: expect(locator).toBeVisible() failed');
    expect(describeGateFailure([
      'error: expected rejection logged by a passing test',
      '(pass) rejects a stale frame',
      '\u001b[31merror\u001b[0m: expect(received).toBe(expected)',
      'Expected: 2',
      `      at <anonymous> (${root}/core/__tests__/finance/lending/loan-covenant.test.ts:41:20)`,
      '(fail) covenant > holds the reserve [1.20ms]',
    ].join('\n'), root)).toBe('core/__tests__/finance/lending/loan-covenant.test.ts:41 error: expect(received).toBe(expected)');
    expect(describeGateFailure([
      '  1) [chromium] › ui/tests/e2e-move.spec.ts:12:5 › moves funds',
      '    Error: expect(received).toBe(expected)',
    ].join('\n'), root)).toBe('ui/tests/e2e-move.spec.ts:12 Error: expect(received).toBe(expected)');
    expect(describeGateFailure('one\n\ntwo\nthree\nSTAND_LOCK_TIMEOUT: 240000ms\n', root)).toBe(
      'two | three | STAND_LOCK_TIMEOUT: 240000ms',
    );
    expect(gateFailureAnnotation('React swap, cancel: E2E', 'a\nb 100%\n')).toBe(
      '::error title=React swap%2C cancel%3A E2E::a | b 100%25',
    );
  });

  test('build-and-test workflow runs automatically on pushes and PRs to main', () => {
    const workflow = readFileSync('.github/workflows/build-and-test.yml', 'utf8');
    expect(workflow).toContain('push:\n    branches: [main]');
    expect(workflow).toContain('pull_request:\n    branches: [main]');
    expect(workflow).toContain('workflow_dispatch:');
  });

  test('CI publishes only the bounded recovery line from Playwright text or buffered stdout', () => {
    const workflow = Bun.YAML.parse(readFileSync('.github/workflows/build-and-test.yml', 'utf8')) as {
      jobs: { 'e2e-tests': { steps: { name?: string; run?: string }[] } };
    };
    const run = workflow.jobs['e2e-tests'].steps.find(step => step.name === 'Report direct-credit recovery numbers')?.run;
    if (!run) throw new Error('Missing direct-credit reporting step');
    const dir = mkdtempSync(join(tmpdir(), 'xln-credit-report-'));
    const reports = join(dir, '.logs/gates/react-direct-credit');
    const summary = join(dir, 'summary');
    const marker = 'CREDIT_REOPEN A=-20000000/7/0>0/6/0 B=20000000/7/0>?/?/?*';
    const buffer = (text: string) => ({ buffer: Buffer.from(text).toString('base64') });
    try {
      mkdirSync(reports, { recursive: true });
      for (const [stdout, expected] of [
        [[{ text: marker + '\n' }], marker],
        [[buffer('noise\0\n' + marker.slice(0, 20)), buffer(marker.slice(20) + '\n')], marker],
        [[buffer(marker + ' unapproved suffix\n')], ''],
      ] as const) {
        writeFileSync(join(reports, 'wallet-results.json'), JSON.stringify({ tests: [{ results: [{ stdout }] }] }));
        writeFileSync(summary, '');
        const step = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', run], {
          cwd: dir, env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
        });
        expect(step.exitCode).toBe(0);
        const line = readFileSync(summary, 'utf8').split(' (')[0];
        expect(line).toBe(expected);
        const output = step.stdout.toString();
        expect(output.startsWith('::error ')).toBe(Boolean(expected));
        expect(output).not.toContain('unapproved suffix');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('deploy-platform refuses destructive reset flags in --mainnet mode', () => {
    for (const flag of ['--reset-mesh', '--fresh']) {
      const result = Bun.spawnSync({
        cmd: ['./scripts/deployment/deploy-platform.sh', '--mainnet', flag],
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain('DEPLOY_MAINNET_RESET_FORBIDDEN');
    }
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['deploy:mainnet']).toContain('--mainnet --code-only');
    expect(pkg.scripts['deploy:mainnet']).not.toContain('--reset-mesh');
    expect(pkg.scripts['deploy:mainnet']).not.toContain('--fresh');
  });

  test('release runs the isolated RPC scenarios in a pinned order after the shared RPC run', () => {
    const result = Bun.spawnSync({
      cmd: ['bun', 'core/scripts/release/run-release-gate.ts', '--profile=release', '--plan'],
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const lines = result.stdout.toString().split('\n').map(line => line.trim());
    const steps = lines.flatMap(line => line.match(/^\d+\. (.+)$/)?.[1] ?? []);
    const first = steps.indexOf('RPC system scenarios');

    expect(result.exitCode).toBe(0);
    expect(steps.slice(first, first + 5)).toEqual([
      'RPC system scenarios',
      'live registration system scenario',
      'cross-j system scenario',
      'MM mesh system scenario',
      'hub 10k storage benchmark',
    ]);
    expect(lines).toContain('bun core/scenarios/run.ts live-registration --mode=rpc --single');
    // The scenario is also a catalog entry, so `--set=all` cannot skip it.
    expect(readFileSync('core/scenarios/runner/catalog.ts', 'utf8')).toContain("id: 'live-registration'");
  });

  test('release runtime core includes the exact recursive cross-j family', () => {
    const result = Bun.spawnSync({
      cmd: ['bun', 'core/scripts/release/run-release-gate.ts', '--profile=release', '--plan'],
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const runtimeCoreCommand = result.stdout
      .toString()
      .split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('bun test core/__tests__'));
    const plannedFamily = runtimeCoreCommand
      ?.split(/\s+/)
      .slice(2)
      .filter(path => isCrossJReleaseTest(path.split('/').at(-1) ?? ''))
      .sort();
    const expectedFamily = collectCrossJReleaseTests('core/__tests__').sort();

    expect(result.exitCode).toBe(0);
    expect(expectedFamily).toContain('core/__tests__/cross-j/swap/cross-jurisdiction-swap-part-3.test.ts');
    expect(expectedFamily).toContain('core/__tests__/storage/recovery/portable/cross-j-output-replay-route.test.ts');
    expect(plannedFamily?.some(path => path.startsWith('core/__tests__/rscore/'))).toBe(false);
    expect(plannedFamily).toEqual(expectedFamily);
  });

  for (const profile of ['quick', 'ci', 'release']) {
    test(`${profile} gates current lending admission and preserves dispute/recovery coverage`, () => {
      const result = Bun.spawnSync({
        cmd: ['bun', 'core/scripts/release/run-release-gate.ts', `--profile=${profile}`, '--plan'],
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode).toBe(0);
      const command = result.stdout
        .toString()
        .split('\n')
        .map(line => line.trim())
        .find(line => line.startsWith('bun test core/__tests__'));
      const paths = command?.split(/\s+/).slice(2) ?? [];
      // Bun treats explicit paths as filters and silently ignores a deleted
      // test when another filter matches. A green partial run is not coverage.
      expect(paths.filter(path => !existsSync(path))).toEqual([]);
      // This runtime-core family executes TS. Required Rust production and
      // semantic gates have their own owner and must be evidenced separately.
      expect(paths.some(path => path.startsWith('core/__tests__/rscore/'))).toBe(false);
      expect(paths).toContain('core/__tests__/security/dispute/evidence/proof-builder.test.ts');
      for (const required of [
        'core/__tests__/proofs/fx-admission.test.ts',
        'core/__tests__/runtime/ingress/recovery/lending-production-admission.test.ts',
        'core/__tests__/finance/lending/rejected-draw.test.ts',
        'core/__tests__/finance/lending/stale-repayment.test.ts',
        'core/__tests__/finance/lending/loan-covenant.test.ts',
        'core/__tests__/finance/state/lending.test.ts',
        'core/__tests__/finance/state/lending-funding.test.ts',
        'core/__tests__/storage/durability/lending-real-crash-recovery.test.ts',
        'core/__tests__/security/dispute/evidence/proof-builder.test.ts',
        'core/__tests__/storage/recovery/portable/local-commit-outbox-replay.test.ts',
      ])
        expect(paths.filter(path => path === required)).toEqual([required]);
    });
  }

  test('publishes only a checked canonical tag through immutable actions', () => {
    const workflow = readFileSync('.github/workflows/distribution-release.yml', 'utf8');
    const actions = [...workflow.matchAll(/uses:\s+\S+@([^\s#]+)/g)].map(match => match[1]);

    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every(revision => /^[0-9a-f]{40}$/.test(revision))).toBe(true);
    expect(workflow).toContain('permissions:\n  contents: read');
    expect(workflow.match(/persist-credentials: false/g)).toHaveLength(4);
    expect(workflow.match(/working-directory: jurisdictions/g)).toHaveLength(3);
    expect(workflow).toContain('RELEASE_TAG: ${{ github.ref_name }}');
    expect(workflow).toContain('test "$RELEASE_REF_TYPE" = tag');
    expect(workflow).toContain('test "$(git rev-parse HEAD)" = "$RELEASE_SHA"');
    const installChromium = workflow.indexOf(
      '- run: bunx playwright install --with-deps --only-shell chromium\n        working-directory: ui',
    );
    expect(installChromium).toBeGreaterThanOrEqual(0);
    expect(workflow.indexOf('- run: bun run check\n')).toBeGreaterThan(installChromium);
    expect(workflow).toContain('- run: bun run test:release-integrity');
    expect(workflow).toContain('git ls-remote --exit-code origin "refs/tags/$RELEASE_TAG^{}"');
    expect(workflow).toContain('test "$remote_sha" = "$RELEASE_SHA"');
    expect(workflow).toContain('gh release create "$RELEASE_TAG"');
    expect(workflow).toContain('Build signed and notarized macOS release');
    expect(workflow).toContain('XLN_MACOS_CODESIGN_IDENTITY');
    expect(workflow).toContain('Build signed Android release');
    expect(workflow).toContain('XLN_ANDROID_KEYSTORE_PATH');
    expect(workflow).toContain('XLN_ANDROID_SIGNER_CERT_SHA256');
    expect(workflow).not.toContain('inputs.tag');
  });

  test('launcher has no mutable registry-tag updater', () => {
    const launcher = readFileSync('packages/npm/xlnfinance/bin/xln.js', 'utf8');
    const channels = readFileSync('release/channels.json', 'utf8');
    expect(launcher).not.toContain('xlnfinance@latest');
    expect(launcher).not.toContain("command === 'update'");
    expect(channels).toContain('versioned-github-release-archive');
    expect(channels).toContain('explicit-immutable-versioned-release-install');
  });

  test('the Docker kit for a hub and a tower names only files, commands and variables that exist', () => {
    type Service = {
      cap_drop: string[];
      command: string[];
      cpus: string;
      environment: Record<string, string>;
      image: string;
      init: boolean;
      mem_limit: string;
      ports: string[];
      read_only: boolean;
      security_opt: string[];
      tmpfs: string[];
      user: string;
      volumes: string[];
      working_dir: string;
    };
    const kit = 'ops/deploy/hub-in-a-box';
    const text = readFileSync(join(kit, 'docker-compose.yml'), 'utf8');
    const { services } = Bun.YAML.parse(text) as { services: Record<string, Service> };
    const readme = readFileSync(join(kit, 'README.md'), 'utf8');
    const { packageManager } = JSON.parse(readFileSync('package.json', 'utf8')) as { packageManager: string };
    const sources: Record<string, string[]> = {
      'xln-hub': [join(kit, 'start-hub.js'), 'packages/npm/xlnfinance/lib/state.js'],
      'xln-watchtower': ['core/node/watchtower/standalone-server.ts', 'core/node/watchtower/action.ts'],
    };
    expect(Object.keys(services)).toEqual(Object.keys(sources));
    for (const [name, service] of Object.entries(services)) {
      expect(service.image).toBe(`oven/${packageManager.replace('@', ':')}`);
      expect(service.user).toBe('1000:1000');
      expect(service.init).toBe(true);
      expect(service.read_only).toBe(true);
      expect(service.cap_drop).toEqual(['ALL']);
      expect(service.security_opt).toEqual(['no-new-privileges:true']);
      expect(service.tmpfs.some(entry => entry.startsWith('/tmp:'))).toBe(true);
      expect(service.mem_limit).toBeTruthy();
      expect(service.cpus).toBeTruthy();
      // Neither container may mount the repository root or .env containing watchtower secrets.
      for (const volume of service.volumes) {
        if (!volume.startsWith('.')) continue;
        const [host, container, mode] = volume.split(':');
        expect(join(kit, host!)).not.toBe('./');
        expect(host!).not.toContain('.env');
        expect(container!.startsWith(`${service.working_dir}/`)).toBe(true);
        expect(mode).toBe('ro');
      }
      // Every published host port defaults to loopback, never 0.0.0.0.
      for (const port of service.ports) {
        expect(port.startsWith('${XLN_BIND_HOST:-127.0.0.1}:')).toBe(true);
        expect(port).not.toContain('0.0.0.0');
      }
      const [program, script] = service.command;
      expect(program).toBe('bun');
      expect(script).toBe(sources[name]![0]!);
      const source = sources[name]!.map(path => readFileSync(path, 'utf8')).join('\n');
      for (const variable of Object.keys(service.environment)) {
        if (variable !== 'NODE_ENV') expect(source).toContain(`process.env['${variable}']`);
      }
    }
    // xln-hub mounts only start-hub.js and the built xlnfinance package (plus its data volume).
    const hubBindTargets = services['xln-hub']!.volumes
      .filter(volume => volume.startsWith('.'))
      .map(volume => volume.split(':')[1]);
    expect(hubBindTargets).toEqual([
      '/app/ops/deploy/hub-in-a-box/start-hub.js',
      '/app/packages/npm/xlnfinance',
    ]);
    // The node answers on one port only (no duplicate 8090:8080 full-API exposure).
    expect(services['xln-hub']!.ports).toHaveLength(1);
    expect(services['xln-hub']!.ports[0]).toEndWith(':8080');
    expect(services['xln-watchtower']!.ports[0]).toEndWith(`:${services['xln-watchtower']!.environment['XLN_WATCHTOWER_PORT']}`);
    // start-hub.js must fail loudly if the watchtower private key ever leaks into xln-hub env.
    expect(readFileSync(join(kit, 'start-hub.js'), 'utf8')).toContain('XLN_HUB_FORBIDS_WATCHTOWER_PRIVATE_KEY');
    for (const [, variable] of text.matchAll(/\$\{([A-Z_]+)/g)) expect(readme).toContain(variable!);
    const quickStartEnv = /2\. Create `ops\/deploy\/hub-in-a-box\/\.env`[\s\S]*?```bash\n([\s\S]*?)```/.exec(readme)?.[1] ?? '';
    for (const [, variable] of text.matchAll(/\$\{([A-Z_]+):\?/g)) expect(quickStartEnv).toContain(`${variable!}=`);
    for (const [path] of readme.matchAll(/(?:packages|scripts|ops|jurisdictions)\/[\w./-]+\.(?:json|js|ts|yml|md)/g)) {
      expect(existsSync(path)).toBe(true);
    }
    // The build of the package compiles each of these folders with its own packages.
    const installed = /^for dir in ([\w. ]+); do /m.exec(readme)![1]!.split(' ');
    expect(installed).toEqual(['.', 'frontend', 'jurisdictions', 'ui']);
    for (const folder of installed) expect(existsSync(join(folder, 'bun.lock'))).toBe(true);
    // The kit replaces these settings of the shared launch, which would ignore other names.
    const launcher = readFileSync('packages/npm/xlnfinance/lib/process.js', 'utf8');
    for (const setting of ['foreground?.host', '...foreground?.env', 'foreground?.jurisdictions', 'ANVIL_RPC: ', 'RELAY_URL: ', 'USE_ANVIL: ', 'XLN_PREDEPLOYED_JURISDICTION_KEY: ']) {
      expect(launcher).toContain(setting);
    }
  });
});
