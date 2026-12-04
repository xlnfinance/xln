import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../..');

// hub-node.ts goes last so declaration-order slices keep ending inside it.
const readHubNodeSource = (): string =>
  [
    'hub/node/token-catalog.ts',
    'hub/node/hub-jurisdiction-binding.ts',
    'hub/node/hub-mesh-plan.ts',
    'hub/node/hub-reserves.ts',
    'hub/node/hub-http.ts',
    'hub-node.ts',
  ].map(file => readFileSync(join(repoRoot, 'core/node/orchestrator', file), 'utf8')).join('\n');

test('dev link banner prints stable subsystem links and bulk import fragments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-dev-links-'));
  const keysPath = join(dir, 'radapter-keys.json');
  const envPath = join(dir, 'radapter-keys.env');

  try {
    const keys = spawnSync('bun', [
      'core/scripts/operations/development/dev-radapter-keys.ts',
      '--web-port',
      '8084',
      '--manager-origin',
      'http://localhost:8085',
      '--api-port',
      '8082',
      '--out',
      keysPath,
      '--env-out',
      envPath,
      '--suppress-url-log',
      '--quiet',
    ], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    expect(keys.status, keys.stderr).toBe(0);

    const bannerArgs = [
      'core/scripts/operations/development/print-dev-links.ts',
      '--web-port',
      '8084',
      '--web-http-port',
      '8085',
      '--web-scheme',
      'http',
      '--api-port',
      '8082',
      '--rpc-port',
      '8545',
      '--rpc2-port',
      '8546',
      '--custody-port',
      '8087',
      '--custody-scheme',
      'http',
      '--custody-daemon-port',
      '8088',
      '--watchtower-port',
      '9100',
      '--ui-port',
      '5183',
      '--keys',
      keysPath,
    ];
    const banner = spawnSync('bun', bannerArgs, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });

    expect(banner.status, banner.stderr).toBe(0);
    expect(banner.stdout).toContain('xln dev control panel');
    expect(banner.stdout).toContain('Wait for DEV_READY');
    expect(banner.stdout).toContain('wallet');
    expect(banner.stdout).toContain('http://localhost:8085/app');
    expect(banner.stdout).toContain('http://localhost:8084/ui/');
    expect(banner.stdout).toContain('network observer');
    expect(banner.stdout).not.toContain('http://localhost:5183/');
    expect(banner.stdout).not.toContain('https://localhost:8084/app');
    expect(banner.stdout).not.toContain('wallet browser QA');
    expect(banner.stdout).toContain('health admin');
    expect(banner.stdout).toContain('http://localhost:8085/health');
    expect(banner.stdout).toContain('qa cockpit');
    expect(banner.stdout).toContain('http://localhost:8085/qa');
    expect(banner.stdout).toContain('remote admin import');
    expect(banner.stdout).toContain('suggested runtimes');
    expect(banner.stdout).toContain('http://127.0.0.1:8082/api/runtime-import?access=admin');
    expect(banner.stdout).toContain('/app#runtime-import-src=');
    expect(banner.stdout).not.toContain('/radapter/manage#runtime-import-src=');
    expect(banner.stdout).toContain('access%3Dadmin');
    expect(banner.stdout).not.toContain('xlnra1.');
    expect(banner.stdout).not.toContain('\u001B]8;;');
    expect(banner.stdout).not.toContain('[open read import]');
    expect(banner.stdout).toContain('runtime import key file:');
    expect(banner.stdout).toContain('http://127.0.0.1:8082/api/health');
    expect(banner.stdout).toContain('http://localhost:8087');
    expect(banner.stdout).toContain('http://127.0.0.1:9100/api/tower/healthz');
    expect(banner.stdout).toContain('suggested runtimes endpoint lists fresh H/MM/Custody import tokens for the app runtime list.');
    expect(banner.stdout).toContain('expected remote runtimes: H1, H2, H3, MM, Custody');
    expect(banner.stdout).toContain('status/logs below:');
    expect(banner.stdout).toContain('VITE_HTTP');
    expect(banner.stdout).toContain('READY');
    expect(banner.stdout).toContain('local tls: disabled');
    expect(banner.stdout).not.toContain('radapter manager QA');
    expect(banner.stdout).not.toContain('radapter inspector');
    expect(banner.stdout).not.toContain('radapter manager');
    expect(banner.stdout).not.toContain('/radapter/manage');
    expect(banner.stdout).not.toContain('key=paste');
    expect(banner.stdout).not.toContain('Open these URLs');
    expect(banner.stdout).not.toContain('?runtimeList=');

    const tlsArgs = [...bannerArgs];
    tlsArgs[tlsArgs.indexOf('--web-scheme') + 1] = 'https';
    tlsArgs[tlsArgs.indexOf('--custody-scheme') + 1] = 'https';
    const tlsBanner = spawnSync('bun', tlsArgs, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    expect(tlsBanner.status, tlsBanner.stderr).toBe(0);
    expect(tlsBanner.stdout).toContain('wallet');
    expect(tlsBanner.stdout).toContain('https://localhost:8084/ui/');
    expect(tlsBanner.stdout).not.toContain('http://localhost:8084/ui/');
    expect(tlsBanner.stdout).toContain('https://localhost:8087');
    expect(tlsBanner.stdout).toContain('local tls: enabled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bun run dev does not print token-bearing runtime import URLs by default', () => {
  const runDev = readFileSync(join(repoRoot, 'scripts/dev/run-dev.sh'), 'utf8');
  const devChild = readFileSync(join(repoRoot, 'scripts/dev/run-dev-child.sh'), 'utf8');
  const runtimeWatcher = readFileSync(join(repoRoot, 'scripts/dev/watch-runtime-build.sh'), 'utf8');

  expect(runDev).not.toContain('XLN_RUNTIME_IMPORT_LOG_URL=1');
  expect(runDev).toContain('bun scripts/dev/supervise-dev.ts');
  expect(runDev).not.toContain('USE_ANVIL=true RUNTIME_VERBOSE_LOGS=');
  expect(runDev).not.toContain('concurrently');
  expect(runDev).toContain('trap cleanup_dev_stack EXIT');
  expect(devChild).toContain('core/node/orchestrator/orchestrator.ts');
  expect(devChild).toContain('DEV_CHILD_ROLE_UNKNOWN');
  expect(devChild).toContain('set -euo pipefail');
  expect(devChild).toContain('VITE_STARTING port=${port}');
  expect(devChild).toContain('"$REPO_ROOT/frontend/node_modules/.bin/vite" dev "$@"');
  expect(devChild).not.toMatch(/\n\s+vite dev "\$@"/);
  expect(devChild).toContain('XLN_AUTO_PROVISION_EXTERNAL_FAUCET="${XLN_AUTO_PROVISION_EXTERNAL_FAUCET:-1}"');
  expect(devChild).not.toContain('XLN_REQUIRE_DIRECT_BASELINE');
  expect(devChild).toContain('./scripts/dev/watch-runtime-build.sh');
  expect(devChild).toContain('scripts/dev/wait-dev-ready.ts');
  expect(runDev).not.toContain('bun build core/runtime.ts');
  expect(runDev).toContain('MESH_LOG_LEVEL="${XLN_LOG_LEVEL:-warn}"');
  expect(devChild).toContain('XLN_LOG_LEVEL="$MESH_LOG_LEVEL"');
  expect(runtimeWatcher).toContain('set -euo pipefail');
  // The watcher bundles through one parameterised helper now; pin the command
  // form and the exact entry/output pair rather than a concatenation that the
  // script no longer contains literally.
  expect(runtimeWatcher).toContain('bun --no-orphans build "$entry"');
  expect(runtimeWatcher).toContain('watch_bundle core/node/api/public/browser.ts frontend/static/runtime.js');
  expect(runtimeWatcher).toContain('watch_bundle core/runtime/workers/account/worker.ts frontend/static/account-worker.js');
  expect(runtimeWatcher).toContain('--external buffer');
  // Blank bundler lines stay out of the dev log; the guard prints only
  // non-whitespace output (it was previously written as the inverted skip).
  expect(runtimeWatcher).toContain('if [[ -n "${line//[[:space:]]/}" ]]');
});

test('dev hub does not disable durable storage during bootstrap', () => {
  const hubNode = readHubNodeSource();

  expect(hubNode).not.toContain("nodeLog.info('dev_bootstrap.storage_disabled'");
  expect(hubNode).not.toContain('DEV_BOOTSTRAP_STORAGE_DISABLED');
  expect(hubNode).not.toContain('BOOTSTRAP_STORAGE_PAUSED');
});
