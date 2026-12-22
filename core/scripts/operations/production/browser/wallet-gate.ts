import { decodeRuntimeManifestEntries } from '../../hlt/boundary/worker-boundary';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { Wallet, parseEther } from 'ethers';
import { createXlnJsonRpcProvider } from '../../../../jurisdiction/adapter/kernel/factory';
import { revealWalletOf } from '../../../../node/watchtower/reveal-port/wallet';
import { requireArray, requireBoundaryInteger, requireBoundaryRecord } from '../../../../protocol/boundary-validation';
import { safeStringify } from '../../../../protocol/serialization';

type WalletGate = {
  tests: string;
  repoRoot: string;
  workDir: string;
  rpcPort: number;
  apiPort: number;
  custodyPort?: number;
  start(name: string, command: string, args: string[], env: Record<string, string>): ChildProcess;
};

const waitForService = async (child: ChildProcess, url: string, towerSigner?: string): Promise<void> => {
  // Cold tower startup includes opening the store. Keep the outer wallet gate deadline unchanged.
  const deadline = Date.now() + (towerSigner ? 40_000 : 20_000);
  let last = 'wallet server has not answered';
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`WALLET_GATE_SERVICE_EXITED:${url}:${child.exitCode ?? child.signalCode}`);
    }
    try {
      const response = await fetch(url, { redirect: 'error', keepalive: false, signal: AbortSignal.timeout(2_000) });
      if (response.ok && towerSigner) {
        const status = requireBoundaryRecord(await response.json(), 'WALLET_GATE_SERVICE_INVALID_HEALTH');
        if (status['service'] !== 'xln-watchtower' || status['signerAddress'] !== towerSigner.toLowerCase()) {
          throw new Error(`WALLET_GATE_SERVICE_IDENTITY_MISMATCH:${url}`);
        }
        if (status['ok'] === true) return;
        last = 'tower not healthy';
      } else {
        await response.body?.cancel();
        if (response.ok) return;
        last = `HTTP ${response.status}`;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('WALLET_GATE_SERVICE_')) throw error;
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`WALLET_GATE_SERVICE_NOT_READY:${url}:${last}`);
};

/** The controller publishes this file only after canonical import readiness passes.
 * General system health can become ready before its scheduled refresh publishes it. */
export const waitForRuntimeImportManifest = async (path: string, timeoutMs = 20_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    const value: unknown = JSON.parse(content);
    if (decodeRuntimeManifestEntries(value).length === 0) throw new Error('WALLET_IMPORT_MANIFEST_EMPTY');
    const root = requireBoundaryRecord(value, 'WALLET_IMPORT_MANIFEST_INVALID');
    const manifest = requireBoundaryRecord(root['manifest'], 'WALLET_IMPORT_MANIFEST_BODY_INVALID');
    if (requireBoundaryInteger(manifest['expiresAt'], 'WALLET_IMPORT_MANIFEST_EXPIRY_INVALID') <= Date.now())
      throw new Error('WALLET_IMPORT_MANIFEST_EXPIRED');
    return;
  }
  throw new Error(`WALLET_IMPORT_MANIFEST_NOT_READY:${path}`);
};

const waitForGateProcess = (child: ChildProcess, stage: string): Promise<void> =>
  new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`WALLET_GATE_PROCESS_FAILED:${stage}:${code}:${signal}`)),
    );
  });

type WalletRevision = Readonly<{ gitHead: string; gitBranch: string; dirty: boolean }>;

export const readWalletRevision = (repoRoot: string, before?: WalletRevision): WalletRevision => {
  // A failed status command must never look like a clean checkout.
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const gitHead = git('rev-parse', '--verify', 'HEAD');
  const gitBranch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (!/^[a-f0-9]{40}$/.test(gitHead) || !gitBranch) throw new Error('WALLET_GATE_REVISION_INVALID');
  const status = git('status', '--short', '--untracked-files=all', '--', 'core', 'ui', 'jurisdictions');
  if (before && before.gitHead !== gitHead) throw new Error('WALLET_GATE_REVISION_CHANGED');
  return { gitHead, gitBranch, dirty: before?.dirty === true || status.length > 0 };
};

const recordWalletGateQaRun = (
  repoRoot: string, tests: readonly string[], startedAt: number, before: WalletRevision,
): void => {
  const { gitHead, gitBranch, dirty } = readWalletRevision(repoRoot, before);
  const completedAt = Date.now();
  const totalMs = Math.max(1, completedAt - startedAt);
  const pwFiles = tests.map(test => (test.startsWith('ui/tests/') ? test : `ui/tests/${test}`));
  const runId = `wallet-gate-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}-${gitHead.slice(0, 9)}`;
  const logsDir = join(repoRoot, '.logs');
  mkdirSync(logsDir, { recursive: true });
  const dbPath = join(logsDir, 'qa-history.sqlite');
  if (!existsSync(dbPath)) return;
  const db = new Database(dbPath);
  try {
    const manifestJson = safeStringify({
      gateConfig: { args: { pwFiles }, tasks: [{ pwTargets: pwFiles }] },
    });
    db.query(
      `INSERT OR REPLACE INTO qa_runs (
        run_id, created_at, completed_at, status, total_ms, total_shards, passed_shards, failed_shards,
        git_head, git_branch, dirty, code_hash, logs_dir, manifest_json, forensic_json
      ) VALUES ($runId, $createdAt, $completedAt, 'passed', $totalMs, 1, 1, 0, $gitHead, $gitBranch, $dirty, $gitHead, $logsDir, $manifestJson, '{}')`,
    ).run({
      $runId: runId,
      $createdAt: startedAt,
      $completedAt: completedAt,
      $totalMs: totalMs,
      $gitHead: gitHead,
      $gitBranch: gitBranch,
      $dirty: dirty ? 1 : 0,
      $logsDir: logsDir,
      $manifestJson: manifestJson,
    });
  } finally {
    db.close();
  }
};

const stripAnsi = (value: string): string => value.split(`${String.fromCharCode(27)}[`).map((part, i) => (i === 0 ? part : part.replace(/^[0-9;]*m/, ''))).join('');

type PwSuite = { file?: string; title?: string; suites?: PwSuite[]; specs?: PwSpec[] };
type PwErrorLocation = { file?: string; line?: number };
type PwResult = {
  status?: string;
  error?: { message?: string };
  errors?: Array<{ message?: string; location?: PwErrorLocation }>;
  stdout?: Array<{ text?: string }>;
};
type PwSpec = { file?: string; title?: string; tests?: Array<{ results?: PwResult[] }> };

const uiTestLocation = (location: PwErrorLocation | undefined, repoRoot: string): string | undefined => {
  if (typeof location?.file !== 'string' || !isAbsolute(location.file)) return;
  const line = location.line;
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) return;
  const path = relative(join(repoRoot, 'ui/tests'), location.file).split(sep).join('/');
  if (!/^(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]sx?$/.test(path) || !existsSync(location.file)) return;
  return `ui/tests/${path}:${line}`;
};

const findFailedSpecDetail = (suites: readonly PwSuite[] | undefined, repoRoot: string): string => {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? []) {
      for (const testItem of spec.tests ?? []) {
        const bad = testItem.results?.find(r => (r.status && r.status !== 'expected' && r.status !== 'passed' && r.status !== 'skipped') || r.error?.message || r.errors?.length);
        const msg = bad?.error?.message ?? bad?.errors?.[0]?.message;
        if (bad || msg) {
          const clean = stripAnsi(String(msg ?? bad?.status ?? 'failed')).replace(/\s+/g, ' ').trim().slice(0, 600);
          const stdoutTail = (bad?.stdout ?? [])
            .map(entry => stripAnsi(entry.text ?? '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .slice(-3)
            .join(' | ')
            .slice(0, 140);
          const suffix = stdoutTail ? ` [stdout: ${stdoutTail}]` : '';
          const file = uiTestLocation(bad?.errors?.[0]?.location, repoRoot) ?? spec.file ?? suite.file ?? 'spec';
          return `${file}:${spec.title ?? 'test'} :: ${clean}${suffix}`;
        }
      }
    }
    const nested = findFailedSpecDetail(suite.suites, repoRoot);
    if (nested) return nested;
  }
  return '';
};

const summarizeBrowserFailure = (reportPath: string, logPath: string, repoRoot: string): string => {
  try {
    if (existsSync(reportPath)) {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8')) as { suites?: PwSuite[]; errors?: Array<{ message?: string }> };
      const specDetail = findFailedSpecDetail(parsed.suites, repoRoot);
      if (specDetail) return specDetail;
      const topErr = parsed.errors?.[0]?.message;
      if (topErr) return stripAnsi(topErr).replace(/\s+/g, ' ').trim().slice(0, 280);
    }
  } catch { /* ignore report parse errors during failure reporting */ }
  try {
    if (existsSync(logPath)) {
      const tail = stripAnsi(readFileSync(logPath, 'utf8')).split('\n').map(l => l.trim()).filter(Boolean).slice(-12).join(' | ');
      if (tail) return tail.slice(-400);
    }
  } catch { /* ignore log read errors during failure reporting */ }
  return '';
};

/** A filtered run is diagnostic. Only whole, observed, passing files can enter the journey ledger. */
export const verifyWalletReport = (raw: unknown, tests: readonly string[], grep?: string, exactTitle?: string) => {
  const report = requireBoundaryRecord(raw, 'WALLET_REPORT_INVALID');
  const stats = requireBoundaryRecord(report['stats'], 'WALLET_REPORT_STATS_MISSING');
  const passed = requireBoundaryInteger(stats['expected'], 'WALLET_REPORT_NO_PASSES', 1);
  for (const key of ['unexpected', 'flaky', 'skipped']) {
    if (requireBoundaryInteger(stats[key], `WALLET_REPORT_${key}`) !== 0)
      throw new Error(`WALLET_REPORT_NOT_GREEN:${key}`);
  }
  if (requireArray(report['errors'], 'WALLET_REPORT_ERRORS').length) throw new Error('WALLET_REPORT_ERRORS');
  const files = new Set<string>();
  const ids = new Set<string>();
  const visit = (suites: unknown): void => {
    for (const entry of requireArray(suites, 'WALLET_REPORT_SUITES')) {
      const suite = requireBoundaryRecord(entry, 'WALLET_REPORT_SUITE');
      for (const item of requireArray(suite['specs'], 'WALLET_REPORT_SPECS')) {
        const spec = requireBoundaryRecord(item, 'WALLET_REPORT_SPEC');
        const file = spec['file'];
        if (exactTitle !== undefined && spec['title'] !== exactTitle) throw new Error('WALLET_REPORT_WRONG_TITLE');
        const id = spec['id'];
        if (typeof file !== 'string' || !tests.includes(file)) throw new Error('WALLET_REPORT_UNEXPECTED_FILE');
        if (typeof id !== 'string' || !id || ids.has(id)) throw new Error('WALLET_REPORT_SPEC_ID');
        const cases = requireArray(spec['tests'], 'WALLET_REPORT_CASES');
        const test = requireBoundaryRecord(cases[0], 'WALLET_REPORT_TEST');
        const results = requireArray(test['results'], 'WALLET_REPORT_RESULTS');
        const result = requireBoundaryRecord(results[0], 'WALLET_REPORT_RESULT');
        if (spec['ok'] !== true || cases.length !== 1 || test['projectName'] !== 'chromium' ||
          test['expectedStatus'] !== 'passed' || test['status'] !== 'expected' ||
          results.length !== 1 || result['status'] !== 'passed' || result['retry'] !== 0 ||
          requireArray(result['errors'], 'WALLET_REPORT_RESULT_ERRORS').length !== 0) {
          throw new Error('WALLET_REPORT_TEST_NOT_PASSED');
        }
        ids.add(id);
        files.add(file);
      }
      if (suite['suites'] !== undefined) visit(suite['suites']);
    }
  };
  visit(report['suites']);
  if (ids.size !== passed) throw new Error('WALLET_REPORT_COUNT_MISMATCH');
  if (exactTitle !== undefined && (passed !== 1 || tests.length !== 1)) throw new Error('WALLET_REPORT_NOT_EXACT');
  if (grep !== undefined || exactTitle !== undefined) return { passed, files: [] };
  if (files.size !== tests.length) throw new Error('WALLET_REPORT_MISSING_FILE');
  return { passed, files: [...files] };
};

// Specs whose verdict depends on production runtime dispositions (log-and-drop,
// not dev fail-fast) run against the exact built release bytes.
const ARTIFACT_TESTS = new Set([
  'e2e-production-wallet.spec.ts',
  'e2e-ledger-entry.spec.ts',
  'e2e-hub-outage-exit.spec.ts',
  'e2e-hub-outage-payout.spec.ts',
]);

/** Reuse the production stand and its leased ports; all children share its cleanup owner. */
export const runWalletBrowserGate = async (input: WalletGate): Promise<string | undefined> => {
  const tests = input.tests.split(',');
  const ui = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_UI'] ?? 'react';
  if (ui !== 'react' && ui !== 'svelte') throw new Error('WALLET_UI_INVALID');
  const grep = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_GREP'];
  const exactTitle = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_EXACT'];
  if (exactTitle !== undefined && (!exactTitle.trim() || tests.length !== 1 || grep !== undefined))
    throw new Error('WALLET_EXACT_ARGUMENT_INVALID');
  const pattern = exactTitle?.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&') ?? grep?.replaceAll('.', '[.]');
  const trace = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_TRACE'];
  if (trace !== undefined && trace !== 'on') throw new Error('WALLET_TRACE_ARGUMENT_INVALID');
  if (grep !== undefined && !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,255}$/.test(grep)) {
    throw new Error('WALLET_TEST_GREP_INVALID');
  }
  if (tests.some(test => !/^(?:[a-z0-9-]+\/)*e2e-[a-z0-9-]+\.spec\.ts$/.test(test)))
    throw new Error('WALLET_TEST_ARGUMENT_INVALID');
  if (ui === 'react' && tests.some(test => /(?:^|\/)e2e-svelte-/.test(test)))
    throw new Error('WALLET_TEST_UI_MISMATCH:svelte');
  const artifactDir = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_ARTIFACT_DIR'];
  if (
    artifactDir !== undefined &&
    (!isAbsolute(artifactDir) || ui !== 'react' || tests.length !== 1 || !ARTIFACT_TESTS.has(tests[0]!))
  )
    throw new Error('WALLET_ARTIFACT_ARGUMENT_INVALID');
  // A supplied archive can be tested here but its bytes need not come from HEAD.
  if (exactTitle !== undefined && artifactDir !== undefined) throw new Error('WALLET_EXACT_REQUIRES_SOURCE');
  const before = grep === undefined && artifactDir === undefined ? readWalletRevision(input.repoRoot) : undefined;
  // Source runs rebuild this candidate; artifact runs preserve the supplied release bytes.
  if (artifactDir === undefined)
    await waitForGateProcess(
      input.start('wallet-runtime-build', process.execPath, ['run', 'build'], {}),
      'runtime-build',
    );
  // The Svelte dev server only serves static files; a fresh checkout has no derivation worker yet.
  if (ui === 'svelte')
    await waitForGateProcess(
      input.start('wallet-static-build', process.execPath, [join(input.repoRoot, 'frontend/copy-static-files.js')], {}),
      'static-build',
    );
  const port = input.rpcPort + 2;
  const origin = `http://127.0.0.1:${port}`;
  const report = join(input.workDir, 'wallet-results.json');
  const towerPort = input.rpcPort + 3;
  const towerOrigin = `http://127.0.0.1:${towerPort}`;
  // Both default Accounts can appoint this stand's tower. Pin each local
  // network before funding the ephemeral signer or accepting a remedy.
  const networks = [
    { rpcUrl: `http://127.0.0.1:${input.rpcPort}`, route: '/rpc', chainId: 31337n },
    { rpcUrl: `http://127.0.0.1:${input.rpcPort + 1}`, route: '/rpc2', chainId: 31338n },
  ];
  const towerSigner = Wallet.createRandom();
  for (const { rpcUrl, chainId } of networks) {
    const provider = createXlnJsonRpcProvider(rpcUrl);
    try {
      if ((await provider.getNetwork()).chainId !== chainId) throw new Error('WALLET_TOWER_PRIVATE_CHAIN_REQUIRED');
      const funder = await provider.getSigner(0);
      for (const { address } of [towerSigner, revealWalletOf(towerSigner)]) {
        await (await funder.sendTransaction({ to: address, value: parseEther('1') })).wait();
      }
    } finally {
      await provider.destroy();
    }
  }
  const tower = input.start(
    'wallet-tower',
    process.execPath,
    [
      join(input.repoRoot, 'core/node/watchtower/standalone-server.ts'),
      '--host',
      '127.0.0.1',
      '--port',
      String(towerPort),
      '--db',
      join(input.workDir, 'watchtower'),
      '--quota-bytes',
      '4194304',
      '--max-bundles',
      '3',
      '--enable-last-resort-agent',
      '--sweep-interval-ms',
      '1000',
    ],
    {
      XLN_JURISDICTIONS_PATH: join(input.workDir, 'prod-mesh', 'jurisdictions.json'),
      XLN_WATCHTOWER_PRIVATE_KEY: towerSigner.privateKey,
      XLN_WATCHTOWER_ALLOWED_RPC_URLS: networks.flatMap(({ rpcUrl, route }) => [
        rpcUrl,
        `${origin}${route}`,
        `http://127.0.0.1:${input.apiPort}${route}`,
      ]).join(','),
    },
  );
  await waitForService(tower, `${towerOrigin}/api/tower/healthz`, towerSigner.address);
  const env = {
    NODE_ENV: artifactDir === undefined ? 'development' : 'production',
    VITE_DEV_PORT: String(port),
    VITE_API_PROXY_TARGET: `http://127.0.0.1:${input.apiPort}`,
    XLN_VITE_FORCE_HTTP: '1',
    SVELTE_E2E_BASE_URL: `${origin}/app`,
    VITE_XLN_WATCHTOWER_URL: towerOrigin,
    UI_E2E_TOWER_URL: towerOrigin,
    XLN_UI_STACK_ORIGIN: `http://127.0.0.1:${input.apiPort}`,
    XLN_UI_RUNTIME_BUNDLE_DIR: artifactDir === undefined ? join(input.repoRoot, 'frontend/static') : '',
    UI_E2E_BASE_URL: origin,
    UI_E2E_PORT: String(port),
    ...(input.custodyPort === undefined ? {} : { CUSTODY_PORT: String(input.custodyPort) }),
    XLN_RDB_ROOT: input.workDir,
    XLN_UI_DISPUTE_PRIVATE_RPC: `http://127.0.0.1:${input.rpcPort}`,
    XLN_UI_DISPUTE_PRIVATE_SECONDARY_RPC: `http://127.0.0.1:${input.rpcPort + 1}`,
    XLN_UI_DISPUTE_PRIVATE_ORIGIN: origin,
    PLAYWRIGHT_JSON_OUTPUT_NAME: report,
  };
  const server = input.start(
    'wallet-server',
    process.execPath,
    ui === 'svelte'
      ? [
          '--cwd',
          join(input.repoRoot, 'frontend'),
          './node_modules/vite/bin/vite.js',
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--strictPort',
        ]
      : [
          join(input.repoRoot, 'ui/node_modules/vite/bin/vite.js'),
          ...(artifactDir === undefined ? [] : ['preview']),
          'ui',
          ...(artifactDir === undefined ? [] : ['--outDir', artifactDir, '--base', '/']),
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--strictPort',
        ],
    env,
  );
  await waitForService(server, `${origin}/api/jurisdictions`);
  if (artifactDir !== undefined) {
    const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
    const prefix = tests[0] === 'e2e-ledger-entry.spec.ts' ? 'ui2/' : '';
    const routes = ['index.html', 'runtime.js', 'account-worker.js'].map(file => ({
      path: prefix + file, file: prefix + file,
    }));
    if (prefix) routes.push(
      { path: 'ui2/settings', file: 'ui2/index.html' },
      { path: 'ui/manage', file: 'index.html' },
    );
    const files = await Promise.all(
      routes.map(async ({ path, file }) => {
        const artifact = readFileSync(join(artifactDir, file));
        const response = await fetch(`${origin}/${path}`, { signal: AbortSignal.timeout(10_000) });
        const servedHash = hash(new Uint8Array(await response.arrayBuffer()));
        const sha256 = hash(artifact);
        if (!response.ok || servedHash !== sha256)
          throw new Error(`WALLET_ARTIFACT_MISMATCH:${path}:${response.status}:${sha256}:${servedHash}`);
        return { path, bytes: artifact.length, sha256 };
      }),
    );
    writeFileSync(join(input.workDir, 'wallet-artifact.json'), safeStringify({ artifactDir, origin, files }, 2));
  }
  const gateStartedAt = Date.now();
  await waitForRuntimeImportManifest(join(input.workDir, 'prod-mesh', 'runtime-import-manifest.json'));
  try {
    await waitForGateProcess(
      input.start(
        'wallet-browser',
        process.execPath,
        [
          join(input.repoRoot, 'ui/node_modules/playwright/cli.js'),
          'test',
          '--config',
          'ui/playwright.config.ts',
          '--project=chromium',
          '--max-failures=1',
          ...(grep === undefined ? ['--forbid-only'] : []),
          '--reporter=list,json',
          ...(trace === 'on' ? ['--trace=on'] : []),
          ...(pattern === undefined ? [] : ['--grep', pattern]),
          '--output',
          join(input.workDir, 'wallet-artifacts'),
          ...tests.map(test => `ui/tests/${test}`),
        ],
        env,
      ),
      'browser',
    );
  } catch (error) {
    const detail = summarizeBrowserFailure(report, join(input.workDir, 'wallet-browser.log'), input.repoRoot);
    if (detail) throw new Error(`${error instanceof Error ? error.message : String(error)} :: ${detail}`, { cause: error });
    throw error;
  }
  const raw: unknown = JSON.parse(readFileSync(report, 'utf8'));
  const { passed, files } = verifyWalletReport(raw, tests, grep, exactTitle);
  if (before && files.length) recordWalletGateQaRun(input.repoRoot, files, gateStartedAt, before);
  console.log(`WALLET_BROWSER_GATE_OK passed=${passed} skipped=0 report=${report}`);
  if (exactTitle === undefined) return undefined;
  readWalletRevision(input.repoRoot, before);
  return 'ui/tests/' + tests[0] + '::' + exactTitle;
};
