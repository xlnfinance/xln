import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import {
  ensureJurisdictionsConfig,
  openDaemonLog,
  PACKAGE_ROOT,
  PORT,
  readOrCreateSecret,
  writeDaemonMetadata,
} from './state.js';

/**
 * Starts the node on its store and records it for the other commands. The launcher leaves it in the
 * background. A container passes `foreground`, because it has to end together with its node.
 */
export const launchDaemon = async ({ version, committedAt, paths, foreground }) => {
  const runtimeSeed = readOrCreateSecret(paths.runtimeSeed, 'xln-runtime', paths);
  const authSeed = readOrCreateSecret(paths.authSeed, 'xln-radapter', paths);
  const controlToken = readOrCreateSecret(paths.controlToken, 'xln-control', paths);
  const instanceId = randomBytes(16).toString('hex');
  const jurisdictions = foreground?.jurisdictions ?? await ensureJurisdictionsConfig(paths);
  if (jurisdictions.warning) {
    console.warn(`xlnfinance: live testnet config unavailable; using last verified cache (${jurisdictions.warning})`);
  }
  const arrakisRpc = String(jurisdictions.config?.jurisdictions?.arrakis?.rpc || '');
  const logDescriptor = openDaemonLog(paths);
  const logStart = fstatSync(logDescriptor).size;
  const child = spawn(process.execPath, [
    paths.server,
    '--host', foreground?.host ?? '127.0.0.1',
    '--port', PORT,
    '--static-dir', paths.app,
    '--server-id', paths.mode === 'dev' ? 'xlnfinance-dev' : 'xlnfinance-testnet',
  ], {
    cwd: PACKAGE_ROOT,
    detached: !foreground,
    stdio: foreground ? ['ignore', 'inherit', 'inherit'] : ['ignore', logDescriptor, logDescriptor],
    env: {
      // Every health answer saves its history, and the folder of the program can be read-only.
      XLN_STORAGE_HISTORY_PATH: join(paths.stateDir, 'storage-health-history.json'),
      XLN_RDB_ROOT: paths.database,
      XLN_JDB_ROOT: paths.stateDir,
      ...process.env,
      NODE_ENV: 'production',
      RUNTIME_VERBOSE_LOGS: '0',
      XLN_UI_BUILD_DIR: paths.ui,
      XLN_PUBLIC_TESTNET_FAUCET_PROXY: paths.mode === 'testnet' ? '1' : '0',
      XLN_DB_PATH: paths.database,
      XLN_JURISDICTIONS_PATH: jurisdictions.path,
      XLN_DISTRIBUTION_VERSION: version,
      XLN_LOCAL_CONTROL_TOKEN: controlToken,
      XLN_LOCAL_INSTANCE_ID: instanceId,
      XLN_LOCAL_OWNER_PROFILE_NAME: 'xln',
      XLN_BRAINVAULT_OWNER_PATH: paths.brainvaultOwner,
      XLN_BRAINVAULT_WORKER_PATH: paths.brainvaultWorker,
      XLN_RADAPTER_AUTH_SEED: authSeed,
      XLN_RADAPTER_REQUIRE_AUTH_SEED: '1',
      XLN_RUNTIME_SEED: runtimeSeed,
      ...(paths.mode === 'dev' ? {
        USE_ANVIL: 'false',
        XLN_LOCAL_SIMULATION: 'true',
        RELAY_URL: `ws://127.0.0.1:${PORT}/relay`,
      } : {
        USE_ANVIL: 'true',
        XLN_LOCAL_SIMULATION: 'false',
        ANVIL_RPC: arrakisRpc,
        XLN_USE_PREDEPLOYED_ADDRESSES: 'true',
        XLN_PREDEPLOYED_JURISDICTION_KEY: 'arrakis',
        RELAY_URL: 'wss://xln.finance/relay',
      }),
      XLN_SKIP_SERVER_BOOTSTRAP: '1',
      ...foreground?.env,
    },
  });
  if (!foreground) child.unref();
  closeSync(logDescriptor);
  if (!child.pid) throw new Error('XLN_DAEMON_PID_MISSING');
  writeDaemonMetadata({
    pid: child.pid,
    instanceId,
    version,
    committedAt,
    mode: paths.mode,
    startedAt: new Date().toISOString(),
    logStart,
    ephemeralTestnet: jurisdictions.ephemeralTestnet,
  }, paths);
  return child;
};

export const isProcessAlive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    throw error;
  }
};

export const openSystemBrowser = (url) => {
  const command = process.platform === 'darwin'
    ? ['open', url]
    : process.platform === 'win32'
      ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
      : ['xdg-open', url];
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: 'ignore' });
  // A server has no browser. The person can open the link through a tunnel to this port.
  child.once('error', () => console.log(`No browser was found here. Open this link within one minute. It works once:\n  ${url}`));
  child.unref();
};

export const stopDaemonProcess = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`XLN_DAEMON_PID_INVALID:${pid}`);
  process.kill(pid, 'SIGTERM');
};
