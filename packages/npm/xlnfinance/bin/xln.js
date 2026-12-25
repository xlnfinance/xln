#!/usr/bin/env bun

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

import {
  assertLauncherPortAvailable,
  consumeCliPairing,
  issueBrowserPairing,
  readDaemonStatus,
  testnetChainAnswers,
  waitForDaemon,
  waitForDaemonStop,
} from '../lib/api.js';
import { launcherCommand } from '../lib/command.js';
import { ask } from '../lib/prompt.js';
import { BRAINVAULT_V1_SPEC_ID, hubUsage, parseHubCommand, RemoteRuntimeAdapter, runHubCommand } from '../dist/launcher-client.js';
import { launchDaemon, openSystemBrowser, stopDaemonProcess } from '../lib/process.js';
import { isRetiredTestnetStore, refusedStackReason, refusedStoreReason, setRetiredStoreAside } from '../lib/retired-store.js';
import {
  DEV_PATHS,
  PORT,
  PACKAGE_ROOT,
  TESTNET_PATHS,
  pathsForMode,
  readDaemonMetadata,
  readLastProgram,
  readOrCreateSecret,
  writeLastProgram,
} from '../lib/state.js';
import source from '../dist/source.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };

const VERSION = String(packageJson.version);
const PROGRAM = { version: VERSION, committedAt: source.committedAt };
const programName = ({ version, committedAt }) =>
  committedAt ? `${version} of ${new Date(committedAt * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : version;
const WALLET = `http://localhost:${PORT}/ui/`;
const PORT_IN_USE = `PORT_${PORT}_IS_NOT_XLNFINANCE`;
const COMMAND = launcherCommand({
  desktop: packageJson.xlnDesktop,
  url: source.url,
  userAgent: process.env.npm_config_user_agent,
});
const RESTART_NOTE = 'After a restart of this computer start it again. While it is stopped, it receives no payments '
  + 'and does not watch its Accounts.';

const ALL_PATHS = [TESTNET_PATHS, DEV_PATHS];

const requireDistributionAssets = (paths) => {
  if (!existsSync(paths.server)) throw new Error(`XLN_SERVER_BUNDLE_MISSING:${paths.server}`);
  if (!existsSync(paths.brainvaultWorker)) {
    throw new Error(`XLN_BRAINVAULT_WORKER_BUNDLE_MISSING:${paths.brainvaultWorker}`);
  }
  if (!existsSync(paths.launcherClient)) {
    throw new Error(`XLNFINANCE_LAUNCHER_CLIENT_BUNDLE_MISSING:${paths.launcherClient}`);
  }
  if (!existsSync(join(paths.ui, 'index.html'))) throw new Error(`XLN_UI_BUNDLE_MISSING:${paths.ui}`);
  if (!existsSync(`${paths.app}/app.html`)) throw new Error(`XLN_APP_BUNDLE_MISSING:${paths.app}/app.html`);
};

const assertOwnedDaemon = (status, metadata) => {
  if (!status?.enabled) throw new Error(PORT_IN_USE);
  if (!metadata?.instanceId || status.instanceId !== metadata.instanceId) {
    throw new Error('XLN_DAEMON_INSTANCE_MISMATCH');
  }
};

const ownedDaemon = (status) => {
  for (const paths of ALL_PATHS) {
    const metadata = readDaemonMetadata(paths);
    if (metadata?.instanceId && status?.instanceId === metadata.instanceId) return { paths, metadata };
  }
  return null;
};

const stopOwnedDaemon = async ({ paths, metadata }) => {
  stopDaemonProcess(metadata.pid);
  await waitForDaemonStop();
  rmSync(paths.pid, { force: true });
};

/** Names the program to return to when an update did not start. A failed start leaves this record as it was. */
const wayBack = (paths) => {
  const last = readLastProgram(paths);
  if (!last || (last.version === PROGRAM.version && last.committedAt === PROGRAM.committedAt)) return '';
  const name = `The last version that worked with this store is ${programName(last)}.`;
  return last.command === COMMAND
    ? `\n${name} To go back to it, install it again.`
    : `\n${name} To go back to it, run:\n  ${last.command} daemon${paths.mode === 'dev' ? ' --dev' : ''}`;
};

const startFailure = async (paths, metadata, error) => {
  const details = `Details: ${COMMAND} logs`;
  if (isRetiredTestnetStore(paths, metadata)) {
    return 'The store of this node belongs to an old XLN testnet. The testnet was started anew, and the testnet Accounts in '
      + 'this store do not exist on it. Testnet money has no value. Your keys stay on this computer and stay in use.\n'
      + 'If you added a network of your own to this node, its Accounts are in the same store. The new store does not watch them.\n'
      + `Set the old store aside, then start the node again:\n  ${COMMAND} set-aside-testnet\n`
      + `Nothing is deleted. The old store stays in ${paths.stateDir}\n${details}`;
  }
  const unreadable = refusedStoreReason(paths, metadata);
  if (unreadable) {
    return `This program cannot open the store of this node. ${unreadable}\n`
      + `The node did not start. Nothing was deleted, and the store stays in ${paths.stateDir}${wayBack(paths)}\n${details}`;
  }
  if (paths.mode === 'testnet' && !(await testnetChainAnswers(paths))) {
    return 'The chain server of the XLN testnet does not answer, and the node cannot check its Accounts without it. '
      + `Nothing was deleted. Run the same command again later.\n${details}`;
  }
  const refused = paths.mode === 'testnet' && refusedStackReason(paths, metadata);
  if (refused) {
    return `This program cannot work with the XLN testnet as it is now. ${refused}\n`
      + `The node did not start and nothing was deleted. Install the newest version of xln and start it again.\n${details}`;
  }
  const tail = existsSync(paths.log)
    ? readFileSync(paths.log, 'utf8').split('\n').slice(-30).join('\n')
    : 'No daemon log was created.';
  return `${error instanceof Error ? error.message : String(error)}\n${tail}${wayBack(paths)}`;
};

const waitUntilReady = async (paths) => {
  const metadata = readDaemonMetadata(paths);
  try {
    const status = await waitForDaemon(metadata?.pid);
    assertOwnedDaemon(status, metadata);
    return status;
  } catch (error) {
    throw new Error(await startFailure(paths, metadata, error), { cause: error });
  }
};

const startDaemon = async (mode = 'testnet') => {
  const paths = pathsForMode(mode);
  const existingStatus = await readDaemonStatus();
  if (existingStatus) {
    const existing = ownedDaemon(existingStatus);
    if (!existing) throw new Error(PORT_IN_USE);
    if (existing.paths.mode !== mode) {
      throw new Error(`XLNFINANCE_${existing.paths.mode.toUpperCase()}_IS_RUNNING:run_xlnfinance_stop_first`);
    }
    assertOwnedDaemon(existingStatus, existing.metadata);
    // Two releases of the testnet can carry one version. The later commit is then the newer program.
    const newer = Bun.semver.order(VERSION, existing.metadata.version) || source.committedAt - existing.metadata.committedAt;
    if (newer <= 0) {
      if (newer < 0) console.log(`The running node is ${programName(existing.metadata)}. This program is older: ${programName(PROGRAM)}.`);
      return existingStatus.ready ? existingStatus : waitUntilReady(paths);
    }
    // An incomplete new version must not end a node that watches its Accounts.
    requireDistributionAssets(paths);
    console.log(`The running node is ${programName(existing.metadata)}. Restarting it as ${programName(PROGRAM)}.`);
    await stopOwnedDaemon(existing);
  }
  await assertLauncherPortAvailable();

  requireDistributionAssets(paths);
  await launchDaemon({ ...PROGRAM, paths });
  const status = await waitUntilReady(paths);
  writeLastProgram({ ...PROGRAM, command: COMMAND }, paths);
  return status;
};

const browserUrl = (pairingToken, onboardingStage) => {
  const params = new URLSearchParams({ xlnPair: pairingToken });
  if (onboardingStage) params.set('xlnOnboarding', onboardingStage);
  return `${WALLET}#${params.toString()}`;
};

const withLocalAdapter = async (paths, action) => {
  const controlToken = readFileSync(paths.controlToken, 'utf8').trim();
  const paired = await consumeCliPairing(controlToken);
  const adapter = new RemoteRuntimeAdapter();
  try {
    await adapter.connect({
      mode: 'remote',
      wsUrl: paired.wsUrl,
      authKey: paired.token,
      requestTimeoutMs: 5_000,
    });
    if (adapter.authLevel !== 'admin') throw new Error('XLNFINANCE_CLI_ADMIN_REQUIRED');
    return await action(adapter);
  } finally {
    adapter.disconnect();
  }
};

const deriveOwnerFromCli = async (adapter, paths) => {
  // A node has one owner. Asking for a second one would take a passphrase and minutes of work, and then refuse.
  if (existsSync(paths.brainvaultOwner)) {
    console.log('This node already has an owner, so it needs no name and no password.');
    return null;
  }
  let passphrase = '';
  try {
    const name = await ask('BrainVault username: ');
    passphrase = await ask('BrainVault password: ', true);
    if (!name) throw new Error('BRAINVAULT_NAME_INVALID');
    if (!passphrase) throw new Error('BRAINVAULT_PASSPHRASE_INVALID');
    console.log(`Deriving BrainVault · factor 4 · 1,000 shards · ${availableParallelism()} CPUs`);
    let lastPercent = -1;
    const result = await adapter.deriveBrainVault({
      specId: BRAINVAULT_V1_SPEC_ID,
      name,
      passphrase,
      shardInput: 4,
      workers: availableParallelism(),
    }, {
      onProgress: (progress) => {
        const percent = Math.floor((progress.completed / progress.total) * 100);
        if (percent === lastPercent && progress.completed !== progress.total) return;
        lastPercent = percent;
        process.stdout.write(`\rBrainVault ${percent}% · ${progress.completed}/${progress.total} · ${progress.workers} workers   `);
      },
    });
    process.stdout.write('\n');
    console.log(`Owner ready in ${(result.derivationTimeMs / 1_000).toFixed(2)}s · ${result.ethereumAddress} · entity ${result.entityId}`);
    return result;
  } finally {
    passphrase = '';
  }
};

const hub = async args => {
  if (args.includes('--help')) return console.log(hubUsage(COMMAND));
  const command = parseHubCommand(args, COMMAND);
  if (command.action === 'plan') return console.log(hubUsage(COMMAND));
  const mode = command.dev ? 'dev' : 'testnet';
  const paths = pathsForMode(mode);
  const status = command.action === 'start' ? await startDaemon(mode) : await readDaemonStatus();
  if (!status) throw new Error(`xln ${mode} is stopped. Start it with:\n  ${COMMAND} hub${command.dev ? ' --dev' : ''}`);
  assertOwnedDaemon(status, readDaemonMetadata(paths));
  if (!status.ready) throw new Error('XLN_DAEMON_NOT_READY');
  console.log(`xln ${mode} daemon · ${WALLET}`);
  await withLocalAdapter(paths, async adapter => {
    if (command.derive) await deriveOwnerFromCli(adapter, paths);
    console.log(await runHubCommand(adapter, command, COMMAND));
  });
};

const openWallet = async ({ deriveCli = false, mode = 'testnet' } = {}) => {
  const paths = pathsForMode(mode);
  const status = await startDaemon(mode);
  assertOwnedDaemon(status, readDaemonMetadata(paths));
  const derived = deriveCli ? await withLocalAdapter(paths, adapter => deriveOwnerFromCli(adapter, paths)) : null;
  const controlToken = readOrCreateSecret(paths.controlToken, 'xln-control', paths);
  const pairingToken = await issueBrowserPairing(controlToken);
  const onboardingStage = derived
    ? 'formation'
    : existsSync(paths.brainvaultOwner) ? '' : 'create';
  const url = browserUrl(pairingToken, onboardingStage);
  openSystemBrowser(url);
  console.log(`xln ${mode} is running at ${WALLET}\n${RESTART_NOTE}`);
};

const showStatus = async () => {
  const status = await readDaemonStatus();
  if (!status) {
    // `stop` removes this record, so a record without an answer is a node that nobody stopped.
    const silent = ALL_PATHS.find(paths => readDaemonMetadata(paths));
    console.log(silent
      ? `xln ${silent.mode} does not answer, but nobody stopped it. If it was started just now, ask again in a minute.\n`
        + 'Otherwise it ended by itself or the computer was restarted. Until you start it again, it receives no payments '
        + `and does not watch its Accounts:\n  ${COMMAND} daemon${silent.mode === 'dev' ? ' --dev' : ''}`
      : 'xln is stopped');
    return;
  }
  const owned = ownedDaemon(status);
  if (!owned) throw new Error(PORT_IN_USE);
  assertOwnedDaemon(status, owned.metadata);
  console.log(`xln ${owned.paths.mode} is running · runtime ${status.ready ? 'ready' : 'starting'} · ${status.version || VERSION}`);
};

const stopDaemon = async () => {
  const status = await readDaemonStatus();
  if (!status) {
    console.log('xln is already stopped');
    return;
  }
  const owned = ownedDaemon(status);
  if (!owned) throw new Error(PORT_IN_USE);
  assertOwnedDaemon(status, owned.metadata);
  await stopOwnedDaemon(owned);
  console.log('xln stopped');
};

const setAsideTestnet = async () => {
  if (ownedDaemon(await readDaemonStatus())?.paths === TESTNET_PATHS) {
    throw new Error(`Nothing was changed. The testnet node is running. Stop it first:\n  ${COMMAND} stop`);
  }
  const aside = setRetiredStoreAside(TESTNET_PATHS, readDaemonMetadata(TESTNET_PATHS));
  console.log(`The old testnet store is now in ${aside}\nStart the node with an empty store and the same keys:\n  ${COMMAND}`);
};

const showLogs = () => {
  const running = ALL_PATHS.find(paths => readDaemonMetadata(paths)?.pid);
  const paths = running || TESTNET_PATHS;
  if (!existsSync(paths.log)) {
    console.log(`No logs yet: ${paths.log}`);
    return;
  }
  console.log(readFileSync(paths.log, 'utf8').split('\n').slice(-120).join('\n'));
};

const runWorkspaceScript = (command, args) => {
  try {
    const packagePath = join(process.cwd(), 'package.json');
    const workspacePackage = JSON.parse(readFileSync(packagePath, 'utf8'));
    if (workspacePackage?.name !== 'xlnfinance' || typeof workspacePackage?.scripts?.[command] !== 'string') return false;
    const result = spawnSync('bun', ['run', command, ...args], { cwd: process.cwd(), stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
};

const main = async () => {
  const argv = process.argv.slice(2);
  const rawCommand = argv.find((argument) => !argument.startsWith('-')) || 'start';
  if (rawCommand === 'hub') return hub(argv.toSpliced(argv.indexOf('hub'), 1));
  if (!packageJson.xlnDesktop && rawCommand !== 'start' && runWorkspaceScript(rawCommand, argv.slice(argv.indexOf(rawCommand) + 1))) return;
  const deriveCli = argv.includes('--derive-cli');
  const devMode = rawCommand === 'dev' || argv.includes('--dev');
  const showVersion = argv.includes('--version') || argv.includes('-v');
  const unknownFlags = argv.filter((argument) => argument.startsWith('--') && !['--derive-cli', '--dev', '--help', '--version'].includes(argument));
  if (unknownFlags.length > 0) throw new Error(`Unknown flag: ${unknownFlags[0]}`);
  const command = rawCommand;
  if (argv.includes('--help')) {
    console.log('xlnfinance [start|dev|daemon|open|status|stop|logs|set-aside-testnet|version|hub] [--derive-cli]');
    console.log('  start (default)  Connect to the current xln.finance production testnet.');
    console.log('  daemon           Run the node in the background without opening a browser.');
    console.log('  hub plan         See how to run and register a hub on this node.');
    console.log('  set-aside-testnet  Keep the store of an old testnet beside a new, empty one. Nothing is deleted.');
    console.log('  dev              Start the self-contained local development network.');
    if (packageJson.xlnDesktop) console.log('  app              Open the installed Xln Wallet app.');
    else console.log('  <bun script>     In an xln checkout, map exactly to bun run <script>.');
    console.log('  --derive-cli  Derive the default 1,000-shard BrainVault owner in this terminal before opening the UI.');
    return;
  }
  if (showVersion || command === 'version') return console.log(VERSION);
  if (command === 'app' && packageJson.xlnDesktop) {
    const executable = process.platform === 'darwin' ? 'MacOS/XLN'
      : process.platform === 'win32' ? 'Xln Wallet.exe' : 'xln-wallet';
    const child = spawn(join(PACKAGE_ROOT, '../../..', executable), [], { detached: true, stdio: 'ignore' });
    child.unref();
    return;
  }
  if (command === 'status') return showStatus();
  if (command === 'stop') return stopDaemon();
  if (command === 'logs') return showLogs();
  if (command === 'set-aside-testnet') return setAsideTestnet();
  if (deriveCli && command !== 'open' && command !== 'start' && command !== 'dev') {
    throw new Error('--derive-cli is supported only with start, open, or dev');
  }
  if (command === 'daemon') {
    await startDaemon(devMode ? 'dev' : 'testnet');
    return console.log(`xln ${devMode ? 'dev' : 'testnet'} daemon is running\n${RESTART_NOTE}`);
  }
  if (command === 'dev') return openWallet({ deriveCli, mode: 'dev' });
  if (command === 'open') return openWallet({ deriveCli, mode: 'testnet' });
  if (command === 'start') return openWallet({ deriveCli, mode: 'testnet' });
  throw new Error(`Unknown command: ${command}. In an xln checkout, xlnfinance <script> maps to bun run <script>.`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
