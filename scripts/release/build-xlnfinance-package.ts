#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { RemoteRuntimeAdapter } from '../../core/node/api/runtime-adapter/remote';
import { BRAINVAULT_V1_SPEC_ID } from '../../brainvault/src/core/primitives/spec';
import { buildHostedWallet } from '../native/build-platforms';
import { testnetFileUrl } from '../../frontend/src/lib/install/testnet-release';
import { runtimeDigest } from '../../ui/tools/offline-copy';

const ROOT = resolve(import.meta.dir, '../..');
const PACKAGE_DIR = join(ROOT, 'packages/npm/xlnfinance');
const DIST_DIR = join(PACKAGE_DIR, 'dist');
const APP_DIR = join(PACKAGE_DIR, 'app');
const CONFIG_DIR = join(PACKAGE_DIR, 'config');
const FRONTEND_BUILD = join(ROOT, 'frontend/build');
const UI_DIR = join(DIST_DIR, 'ui');
const skipBuild = process.argv.includes('--skip-build');
const shouldPack = process.argv.includes('--pack');
/** Packs the file of a GitHub release of this commit instead of the npm package. */
const forGitHub = process.argv.includes('--github');
const localSmoke = process.argv.includes('--local-smoke');
const shouldSmoke = localSmoke || process.argv.includes('--smoke');
if (localSmoke && process.argv.includes('--smoke')) throw new Error('XLNFINANCE_SMOKE_MODE_CONFLICT');

const run = (command: string, args: string[], cwd = ROOT): void => {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.status}`);
};

const jsonFile = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const walkFiles = (root: string): string[] => readdirSync(root, { withFileTypes: true })
  .flatMap(entry => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? walkFiles(path) : entry.isFile() ? [path] : [];
  })
  .sort();

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

const includeLauncherAppAsset = (source: string): boolean => {
  if (basename(source) === '.DS_Store') return false;
  const asset = relative(FRONTEND_BUILD, source).replaceAll('\\', '/');
  if (!asset || asset.startsWith('..')) return true;
  const topLevel = asset.split('/')[0] || '';
  return topLevel !== 'docs-catalog' && !topLevel.startsWith('llms');
};

const assertPortableServerBundle = (): void => {
  const server = readFileSync(join(DIST_DIR, 'server.js'), 'utf8');
  const worker = join(DIST_DIR, 'brainvault-worker-native.js');
  const launcherClient = join(DIST_DIR, 'launcher-client.js');
  const custodyWorker = join(DIST_DIR, 'brainvault-custody-native.js');
  const stackWorker = join(DIST_DIR, 'stack-manager-native.js');
  // Without it the node stops for good at its first Account.
  const accountWorker = join(DIST_DIR, 'account-worker.js');
  if (!statSync(accountWorker).isFile()) throw new Error('XLNFINANCE_ACCOUNT_WORKER_MISSING');
  if (readFileSync(accountWorker, 'utf8').includes(ROOT)) throw new Error('XLNFINANCE_ACCOUNT_WORKER_BUILD_PATH');
  if (!statSync(stackWorker).isFile()) throw new Error('XLNFINANCE_STACK_MANAGER_WORKER_MISSING');
  if (readFileSync(stackWorker, 'utf8').includes(ROOT)) throw new Error('XLNFINANCE_STACK_MANAGER_WORKER_BUILD_PATH');
  if (!statSync(custodyWorker).isFile()) throw new Error('XLNFINANCE_CUSTODY_WORKER_MISSING');
  if (readFileSync(custodyWorker, 'utf8').includes(ROOT)) throw new Error('XLNFINANCE_CUSTODY_WORKER_BUILD_PATH');
  if (server.includes(ROOT)) throw new Error(`XLNFINANCE_SERVER_BUNDLE_CONTAINS_BUILD_PATH:${ROOT}`);
  if (!server.includes('classic-level')) throw new Error('XLNFINANCE_SERVER_BUNDLE_MISSING_LEVEL_IMPORT');
  if (!server.includes('@node-rs/argon2')) throw new Error('XLNFINANCE_SERVER_BUNDLE_MISSING_ARGON2_IMPORT');
  if (!statSync(worker).isFile()) throw new Error(`XLNFINANCE_BRAINVAULT_WORKER_MISSING:${worker}`);
  if (!statSync(launcherClient).isFile()) throw new Error(`XLNFINANCE_LAUNCHER_CLIENT_MISSING:${launcherClient}`);
};

const assertVersions = (): string => {
  const root = jsonFile<{ version: string }>(join(ROOT, 'package.json'));
  const packageFile = jsonFile<{ version: string }>(join(PACKAGE_DIR, 'package.json'));
  if (root.version !== packageFile.version) {
    throw new Error(`XLNFINANCE_VERSION_MISMATCH:root=${root.version}:package=${packageFile.version}`);
  }
  return root.version;
};

const buildPackage = (): void => {
  const version = assertVersions();
  if (!skipBuild) {
    run('bun', ['run', 'build']);
    // The frontend embeds contract artifacts. A freshly merged checkout can still
    // have ignored Hardhat artifacts from the previous source revision, so compile
    // from the current Solidity sources before copy-static-files consumes them.
    run('bun', ['run', 'compile'], join(ROOT, 'jurisdictions'));
    run('bun', ['run', 'build'], join(ROOT, 'frontend'));
  }
  const hostedWallet = buildHostedWallet(skipBuild);
  rmSync(DIST_DIR, { recursive: true, force: true });
  rmSync(APP_DIR, { recursive: true, force: true });
  rmSync(CONFIG_DIR, { recursive: true, force: true });
  mkdirSync(DIST_DIR, { recursive: true });
  mkdirSync(CONFIG_DIR, { recursive: true });
  run('bun', [
    'build',
    'core/node/api/server/index.ts',
    '--target=bun',
    '--external=classic-level',
    '--external=@node-rs/argon2',
    '--external=msgpackr-extract',
    '--external=secp256k1',
    '--external=solc',
    `--outfile=${join(DIST_DIR, 'server.js')}`,
  ]);
  run('bun', [
    'build',
    'core/runtime/workers/account/worker.ts',
    '--target=bun',
    '--external=classic-level',
    '--external=@node-rs/argon2',
    '--external=msgpackr-extract',
    '--external=secp256k1',
    `--outfile=${join(DIST_DIR, 'account-worker.js')}`,
  ]);
  run('bun', [
    'build',
    'core/node/api/server/control/stack-manager/native-worker.ts',
    '--target=bun',
    '--external=classic-level',
    '--external=@node-rs/argon2',
    '--external=msgpackr-extract',
    '--external=secp256k1',
    `--outfile=${join(DIST_DIR, 'stack-manager-native.js')}`,
  ]);
  run('bun', [
    'build',
    'core/node/api/server/ownership/brainvault-native-worker.ts',
    '--target=bun',
    '--external=classic-level',
    '--external=@node-rs/argon2',
    '--external=msgpackr-extract',
    '--external=secp256k1',
    `--outfile=${join(DIST_DIR, 'brainvault-custody-native.js')}`,
  ]);
  run('bun', [
    'build',
    'brainvault/src/native/workers/native.ts',
    '--target=bun',
    '--external=@node-rs/argon2',
    `--outfile=${join(DIST_DIR, 'brainvault-worker-native.js')}`,
  ]);
  run('bun', [
    'build',
    'packages/npm/xlnfinance/src/launcher-client.ts',
    '--target=bun',
    `--outfile=${join(DIST_DIR, 'launcher-client.js')}`,
  ]);
  assertPortableServerBundle();
  const [commit, time] = spawnSync('git', ['show', '-s', '--format=%H %ct', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim().split(' ');
  const committedAt = Number(time);
  if (!commit || !Number.isSafeInteger(committedAt) || committedAt <= 0) throw new Error('XLNFINANCE_SOURCE_COMMIT_UNKNOWN');
  writeFileSync(join(DIST_DIR, 'source.json'), JSON.stringify({ committedAt, ...(forGitHub ? { url: testnetFileUrl(commit, 'launcher') } : {}) }));
  cpSync(FRONTEND_BUILD, APP_DIR, {
    recursive: true,
    filter: includeLauncherAppAsset,
  });
  cpSync(hostedWallet, UI_DIR, { recursive: true, filter: source => basename(source) !== '.DS_Store' });
  cpSync(join(ROOT, 'jurisdictions/jurisdictions.json'), join(CONFIG_DIR, 'jurisdictions.json'));

  const files = [...walkFiles(DIST_DIR), ...walkFiles(APP_DIR), ...walkFiles(CONFIG_DIR)];
  const packagedPaths = files.map(path => relative(PACKAGE_DIR, path).replaceAll('\\', '/'));
  const externalSourceLeak = packagedPaths.find(path => path.split('/').includes('brainvault'));
  if (externalSourceLeak) {
    throw new Error(`XLNFINANCE_EXTERNAL_BRAINVAULT_SOURCE_INCLUDED:${externalSourceLeak}`);
  }
  const manifest = {
    schemaVersion: 1,
    version,
    files: files.map((path, index) => ({
      path: packagedPaths[index]!,
      bytes: statSync(path).size,
      sha256: sha256(path),
    })),
  };
  writeFileSync(join(DIST_DIR, 'bundle-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`xlnfinance ${version}: ${manifest.files.length} files ready`);
};

const responseJson = async (response: Response): Promise<Record<string, unknown>> => {
  const payload = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(String(payload['error'] || `HTTP_${response.status}`));
  return payload;
};

const pairPackedRuntime = async (state: string): Promise<RemoteRuntimeAdapter> => {
  // A successful daemon start guarantees RPC readiness on the first attempt.
  let adapter: RemoteRuntimeAdapter | null = null;
  try {
    const controlToken = readFileSync(join(state, 'control-token'), 'utf8').trim();
    const issued = await responseJson(await fetch('http://127.0.0.1:8080/api/local-pairing/issue', {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
      headers: { authorization: `Bearer ${controlToken}` },
    }));
    const consumed = await responseJson(await fetch('http://localhost:8080/api/local-pairing/consume', {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:8080',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ pairingToken: issued['pairingToken'] }),
    }));
    const manifest = consumed['manifest'] as { entries?: Array<{ wsUrl?: string; token?: string }> };
    const entry = manifest.entries?.[0];
    if (!entry?.wsUrl || !entry.token) throw new Error('XLNFINANCE_PACKAGE_SMOKE_PAIRING_MANIFEST_INVALID');
    adapter = new RemoteRuntimeAdapter();
    await adapter.connect({
      mode: 'remote',
      wsUrl: entry.wsUrl,
      authKey: entry.token,
      requestTimeoutMs: 5_000,
    });
    if (adapter.authLevel !== 'admin') throw new Error('XLNFINANCE_PACKAGE_SMOKE_ADMIN_REQUIRED');
    return adapter;
  } catch (error) {
    adapter?.disconnect();
    throw error;
  }
};

const awaitHeight = async (adapter: RemoteRuntimeAdapter, minimum: number): Promise<number> => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const head = await adapter.read<{ latestHeight: number }>('head');
    if (head.latestHeight >= minimum) return head.latestHeight;
    await Bun.sleep(100);
  }
  throw new Error(`XLNFINANCE_PACKAGE_SMOKE_HEIGHT_TIMEOUT:${minimum}`);
};

// Compare the installed daemon's responses to the staged files, including the lazy runtime bundles.
const smokePackedWallets = async (): Promise<void> => {
  const check = async (url: string, file: string) => {
    const response = await fetch(`http://127.0.0.1:8080${url}`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!response.ok || !Buffer.from(await response.arrayBuffer()).equals(readFileSync(file))) {
      throw new Error(`XLNFINANCE_PACKAGE_SMOKE_ASSET_MISMATCH:${url}`);
    }
  };
  await check('/app?observer=1', join(APP_DIR, 'app.html'));
  const digest = runtimeDigest(APP_DIR);
  for (const shell of ['ui', 'ui2']) {
    const dir = shell === 'ui' ? UI_DIR : join(UI_DIR, 'ui2');
    const index = join(dir, 'index.html');
    await check(`/${shell}/`, index);
    const html = readFileSync(index, 'utf8');
    const assets = html.matchAll(/(?:src|href)="\/(ui2?)\/(assets\/[^"]+)"/g);
    for (const [, base, file] of assets) await check(`/${base}/${file}`, join(dir, file!));
    for (const bundle of ['runtime', 'account-worker']) {
      await check(`/${shell}/assets/${bundle}-${digest}.js`, join(APP_DIR, `${bundle}.js`));
    }
  }
};

const smokePackedPackage = async (version: string): Promise<void> => {
  const archive = join(PACKAGE_DIR, `xlnfinance-${version}.tgz`);
  const workspace = mkdtempSync(join(tmpdir(), 'xlnfinance-package-smoke-'));
  let stateRoot = join(workspace, 'state');
  const state = join(stateRoot, localSmoke ? 'dev' : 'testnet');
  const daemon = localSmoke ? ['daemon', '--dev'] : ['daemon'];
  let activeState = state;
  const project = join(workspace, 'project');
  const environment = localSmoke
    ? { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        INTERNAL_RELAY_URL: 'ws://localhost:8080/relay' }
    : process.env;
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{"private":true}\n');
  let executable = '';

  const command = (args: string[]): void => {
    const result = spawnSync('bun', args, {
      cwd: project,
      env: { ...environment, XLNFINANCE_STATE_DIR: stateRoot },
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (result.status !== 0) {
      const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
      let daemonLog = '';
      try {
        daemonLog = readFileSync(join(activeState, 'xln.log'), 'utf8').split('\n').slice(-80).join('\n').trim();
      } catch {
        // The daemon may fail before opening its log; command output remains authoritative.
      }
      throw new Error(
        `XLNFINANCE_PACKAGE_SMOKE_FAILED:${args.join(' ')}\n${output}`
        + (daemonLog ? `\n--- daemon log ---\n${daemonLog}` : ''),
      );
    }
  };

  try {
    command(['add', '--offline', archive]);
    executable = join(project, 'node_modules', '.bin', 'xlnfinance');
    command([executable, ...daemon]);
    command([executable, 'status']);
    await smokePackedWallets();
    const firstAdapter = await pairPackedRuntime(state);
    const brainVault = await firstAdapter.deriveBrainVault({
      specId: BRAINVAULT_V1_SPEC_ID,
      name: 'xlnfinance-package-smoke',
      passphrase: 'package-smoke-secret-123456',
      shardInput: 1,
      workers: 256,
    });
    if (brainVault.ethereumAddress !== '0x085509050d1A7c061eeDD0dF1084A9766E153b0c') {
      throw new Error(`XLNFINANCE_PACKAGE_SMOKE_BRAINVAULT_ADDRESS_MISMATCH:${brainVault.ethereumAddress}`);
    }
    if ('mnemonic24' in brainVault) throw new Error('XLNFINANCE_PACKAGE_SMOKE_BRAINVAULT_DEFAULT_SECRET_LEAK');
    let browserRevealDenied = false;
    try {
      await firstAdapter.revealBrainVaultMnemonic();
    } catch (error) {
      browserRevealDenied = String(error).includes('vault-owner lane required');
    }
    if (!browserRevealDenied) throw new Error('XLNFINANCE_PACKAGE_SMOKE_BROWSER_RECOVERY_NOT_DENIED');
    const ownerPath = join(state, 'brainvault-owner.json');
    if ((statSync(ownerPath).mode & 0o777) !== 0o600) {
      throw new Error('XLNFINANCE_PACKAGE_SMOKE_BRAINVAULT_OWNER_MODE_INVALID');
    }
    const ownerBeforeRestart = readFileSync(ownerPath, 'utf8');
    const recovery = JSON.parse(ownerBeforeRestart) as { mnemonic24?: string };
    if (String(recovery.mnemonic24 || '').trim().split(/\s+/).length !== 24) {
      throw new Error('XLNFINANCE_PACKAGE_SMOKE_BRAINVAULT_RECOVERY_INVALID');
    }
    firstAdapter.disconnect();
    const ownerAdapter = await pairPackedRuntime(state);
    const before = (await ownerAdapter.read<{ latestHeight: number }>('head')).latestHeight;
    const sequence = ownerAdapter.nextCommandSequence;
    if (!sequence) throw new Error('XLNFINANCE_PACKAGE_SMOKE_COMMAND_SEQUENCE_MISSING');
    await ownerAdapter.send({ runtimeTxs: [], entityInputs: [], jInputs: [] }, {
      commandId: 'xlnfinance-package-smoke-0001',
      commandSequence: sequence,
    });
    const committed = await awaitHeight(ownerAdapter, before + 1);
    ownerAdapter.disconnect();
    command([executable, 'stop']);
    command([executable, ...daemon]);
    command([executable, 'status']);
    const restartedAdapter = await pairPackedRuntime(state);
    const restored = await awaitHeight(restartedAdapter, committed);
    const restoredEntities = await restartedAdapter.read<Array<{ entityId: string }>>('entities');
    if (!restoredEntities.some(entity => entity.entityId.toLowerCase() === brainVault.entityId.toLowerCase())) {
      throw new Error('XLNFINANCE_PACKAGE_SMOKE_BRAINVAULT_OWNER_NOT_RESTORED');
    }
    if (readFileSync(ownerPath, 'utf8') !== ownerBeforeRestart) {
      throw new Error('XLNFINANCE_PACKAGE_SMOKE_BRAINVAULT_RECOVERY_CHANGED_AFTER_RESTART');
    }
    restartedAdapter.disconnect();
    command([executable, 'stop']);
    // CI switches from testnet to dev within one installation. A local run
    // exercises the same restart and isolation checks with two dev stores.
    if (localSmoke) stateRoot = join(workspace, 'isolated');
    const devState = join(stateRoot, 'dev');
    activeState = devState;
    command([executable, 'daemon', '--dev']);
    command([executable, 'status']);
    const devConfig = JSON.parse(readFileSync(join(devState, 'jurisdictions.json'), 'utf8')) as {
      jurisdictions?: { arrakis?: { rpc?: string } };
    };
    if (devConfig.jurisdictions?.arrakis?.rpc !== 'http://127.0.0.1:20740') {
      throw new Error('XLNFINANCE_PACKAGE_SMOKE_DEV_CONFIG_INVALID');
    }
    const devAdapter = await pairPackedRuntime(devState);
    await devAdapter.read('head');
    const isolated = await devAdapter.read<Array<{ entityId: string }>>('entities');
    devAdapter.disconnect();
    if (isolated.some(entity => entity.entityId.toLowerCase() === brainVault.entityId.toLowerCase()) ||
        readFileSync(ownerPath, 'utf8') !== ownerBeforeRestart) {
      throw new Error('XLNFINANCE_PACKAGE_SMOKE_STATE_NOT_ISOLATED');
    }
    command([executable, 'stop']);
    console.log(
      `xlnfinance ${version}: BrainVault ${brainVault.ethereumAddress} (${brainVault.derivationTimeMs}ms, ${brainVault.workers}w), `
      + `admin write ${before}->${committed}, restart restored ${restored}, dev isolated`,
    );
  } finally {
    if (executable) {
      spawnSync('bun', [executable, 'stop'], {
        cwd: project,
        env: { ...environment, XLNFINANCE_STATE_DIR: stateRoot },
        stdio: 'ignore',
        timeout: 10_000,
      });
    }
    rmSync(workspace, { recursive: true, force: true });
  }
};

buildPackage();
const version = assertVersions();
if (shouldPack || shouldSmoke) run('bun', ['pm', 'pack'], PACKAGE_DIR);
if (shouldSmoke) await smokePackedPackage(version);
