import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { XLN_RELEASE_PATHS } from '../../tools/release-snapshot/scope.ts';

const isCrossJReleaseTest = (name: string): boolean =>
  name.endsWith('.test.ts') &&
  ['cross-j', 'cross-jurisdiction', 'hash-ladder', 'pull-registry'].some(marker => name.includes(marker));

const collectCrossJReleaseTests = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'rscore' ? [] : collectCrossJReleaseTests(path);
    return entry.isFile() && isCrossJReleaseTest(entry.name) ? [path] : [];
  });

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

  test('every GitHub workflow action is pinned to an immutable commit', () => {
    const workflows = readdirSync('.github/workflows')
      .filter(name => name.endsWith('.yml'))
      .map(name => `.github/workflows/${name}`);
    expect(workflows.length).toBeGreaterThan(0);
    for (const path of workflows) {
      const workflow = readFileSync(path, 'utf8');
      const actions = [...workflow.matchAll(/^\s*uses:\s+\S+@([^\s#]+)/gm)].map(match => match[1]);
      expect(actions.length).toBeGreaterThan(0);
      expect(actions.every(revision => /^[0-9a-f]{40}$/.test(revision))).toBe(true);
    }
  });

  for (const profile of ['ci', 'release']) {
    test(`${profile} runs React and Svelte owning wallet E2E after cheaper release checks`, () => {
      const result = Bun.spawnSync({
        cmd: ['bun', 'core/scripts/release/run-release-gate.ts', `--profile=${profile}`, '--plan'],
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = result.stdout.toString();
      const commands = stdout.split('\n').map(line => line.trim());
      const browserCommands = commands.filter(command => command.startsWith('XLN_LOCAL_PROD_SMOKE_DIR='));
      expect(result.exitCode).toBe(0);
      expect(browserCommands.map(command => command.match(/XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=(\S+)/)?.[1])).toEqual([
        'e2e-payment.spec.ts,e2e-lending-availability.spec.ts,e2e-reserve-funding.spec.ts',
        'e2e-direct-credit.spec.ts',
        'e2e-collateral.spec.ts',
        'e2e-swap.spec.ts',
        'e2e-swap-cancel.spec.ts',
        'e2e-cross-swap.spec.ts',
        'e2e-cross-swap-partial.spec.ts',
        'e2e-dispute-finality.spec.ts',
        'e2e-dispute-protection.spec.ts',
        'e2e-file-restore.spec.ts',
        'e2e-tower-restore.spec.ts,e2e-sovereignty.spec.ts',
        'e2e-lending.spec.ts,lending/e2e-bank-policy.spec.ts,lending/e2e-demand.spec.ts,lending/e2e-principal.spec.ts,lending/e2e-unfunded.spec.ts',
        'e2e-wallet-entry.spec.ts,e2e-demo-sync.spec.ts,e2e-tutorial-company.spec.ts',
        'e2e-home-faucet.spec.ts,e2e-move.spec.ts',
        'e2e-tour.spec.ts',
        'e2e-svelte-pay.spec.ts,e2e-svelte-swap-notification.spec.ts,e2e-svelte-tutorial.spec.ts',
        'e2e-svelte-cross-tutorial.spec.ts,lending/e2e-svelte-principal.spec.ts',
        'e2e-svelte-dispute-finality.spec.ts,e2e-svelte-tower-restore.spec.ts',
      ]);
      const svelteCommands = browserCommands.filter(command => command.includes('XLN_LOCAL_PROD_SMOKE_WALLET_UI=svelte'));
      expect(svelteCommands).toHaveLength(3);
      for (const command of browserCommands) {
        expect(command).toContain('bun run stand:run');
        expect(command).toContain('bun run prod:smoke:local');
      }
      const gas = commands.find(command => command.includes('--reason signed-exit-gas'));
      expect(gas).toContain('Dispute(GasAdmission|IngressGas|CounterGas)Test|FundingExitTest');
      expect(commands.indexOf(gas!)).toBeLessThan(commands.indexOf(browserCommands[0]!));
      expect(stdout).not.toMatch(/bun run test:e2e:(?:fast|core|full)/);
    });
  }

  test('build-and-test workflow runs automatically on pushes and PRs to main', () => {
    const workflow = readFileSync('.github/workflows/build-and-test.yml', 'utf8');
    expect(workflow).toContain('push:\n    branches: [main]');
    expect(workflow).toContain('pull_request:\n    branches: [main]');
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('.logs/gates/svelte-*/wallet-results.json');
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
      expect(paths).toContain('core/__tests__/security/dispute/proof-builder.test.ts');
      for (const required of [
        'core/__tests__/proofs/fx-admission.test.ts',
        'core/__tests__/runtime/ingress/recovery/lending-production-admission.test.ts',
        'core/__tests__/finance/lending/rejected-draw.test.ts',
        'core/__tests__/finance/lending/stale-repayment.test.ts',
        'core/__tests__/finance/lending/loan-covenant.test.ts',
        'core/__tests__/finance/state/lending.test.ts',
        'core/__tests__/finance/state/lending-funding.test.ts',
        'core/__tests__/storage/durability/lending-real-crash-recovery.test.ts',
        'core/__tests__/security/dispute/proof-builder.test.ts',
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
});
